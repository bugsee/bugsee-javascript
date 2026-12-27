import { describe, expect, it, vi } from 'vitest';
import { createObscuringComposer } from './obscuring-composer';
import type { SecureArea } from './protocol';

// #792: a frame element under a CSS `transform` / `scale` / `rotate` / `zoom` (its own, or an ancestor's) has a TRANSFORMED bounding rect,
// while the framed document's coordinates are not: placing them by rect.left/top under-masks (measured up to 64 px in WebKit). The scale
// cannot be recovered exactly in general, so the frame is masked WHOLE instead (collapsed to its bounding rect, fail closed).
// Real engines (Chromium 1259, WebKit 2388, measured 2026-12-25): offsetWidth/Height are the UNtransformed, UNzoomed border-box size, so
// bounding width/height != offsetWidth/Height under scale, zoom and non-square rotation; `transform`/`rotate` computed styles name the rest.

type Style = { transform?: string; rotate?: string; scale?: string; offsetPath?: string };
type FrameOpts = {
  top?: number;
  left?: number;
  /** the bounding rect size */
  w?: number;
  h?: number;
  /** the layout (untransformed) size; undefined = the element exposes none (a fake) */
  ow?: number;
  oh?: number;
  style?: Style;
  /** the ancestors' computed styles, nearest first */
  ancestors?: Style[];
  /** the nearest ancestor is the HOST of a shadow root the frame sits in (no parentElement) */
  viaShadowHost?: boolean;
  /** the nearest ancestor is reached through assignedSlot (a slotted frame), not parentElement */
  viaSlot?: boolean;
  /** ... and that light host is a known (open) shadow host: a slotted child is NOT a closed-root child */
  slotHostKnown?: boolean;
  /** the nearest ancestor is the light-DOM host of a CLOSED shadow root: the child has no assignedSlot, and the tracker knows the host */
  closedHost?: boolean;
  /** the same, for the ancestor at this index (a closed host further up the chain: `<closed-host><div><iframe>`) */
  closedHostAt?: number;
  /** the index of an ancestor that is an SVG element */
  svgAt?: number;
  /** the root node answers a DOCUMENT (nodeType 9) whose named-access `host` is a rotated element */
  docHost?: boolean;
  styleThrows?: boolean;
};

function setup(opts: FrameOpts) {
  const f = { ...opts };
  let mutate: () => void = () => undefined;
  class FakeMO {
    constructor(cb: () => void) {
      mutate = cb;
    }
    observe = () => undefined;
    disconnect = () => undefined;
  }
  const onCompose = vi.fn();
  const listeners = new Set<(e: unknown) => void>();
  const childWin: { parent?: unknown } = {};
  const el: Record<string, unknown> = {
    contentWindow: childWin,
    getBoundingClientRect: () => ({
      top: f.top ?? 0,
      left: f.left ?? 0,
      bottom: (f.top ?? 0) + (f.h ?? 100),
      right: (f.left ?? 0) + (f.w ?? 100),
    }),
  };
  Object.defineProperty(el, 'offsetWidth', { get: () => f.ow });
  Object.defineProperty(el, 'offsetHeight', { get: () => f.oh });
  const hostRoots: Array<{ host: unknown; querySelectorAll(): unknown[] }> = [];
  const styles = new Map<unknown, Style | undefined>([[el, undefined]]);
  let prev: Record<string, unknown> = el;
  (f.ancestors ?? []).forEach((style, i) => {
    const anc: Record<string, unknown> = {};
    styles.set(anc, style);
    if (f.svgAt === i) {
      anc.namespaceURI = 'http://www.w3.org/2000/svg';
    }
    if (i === 0 && f.viaShadowHost) {
      prev.getRootNode = () => ({ nodeType: 11, host: anc });
    } else if (i === 0 && f.viaSlot) {
      // a real slotted node has BOTH: the slot, and the light-DOM host as its parentElement
      prev.assignedSlot = anc;
      const lightHost = { lightHost: true };
      if (f.slotHostKnown) {
        hostRoots.push({ host: lightHost, querySelectorAll: () => [] });
      }
      prev.parentElement = lightHost;
    } else if ((i === 0 && f.closedHost) || f.closedHostAt === i) {
      hostRoots.push({ host: anc, querySelectorAll: () => [] });
      prev.parentElement = anc;
    } else {
      prev.parentElement = anc;
    }
    prev = anc;
  });
  if (f.docHost) {
    const bad: Record<string, unknown> = {};
    styles.set(bad, { rotate: '90deg' });
    prev.getRootNode = () => ({ nodeType: 9, host: bad });
  }
  const win: Record<string, unknown> = {
    parent: { postMessage: vi.fn() },
    addEventListener: (t: string, l: (e: unknown) => void) => {
      if (t === 'message') listeners.add(l);
    },
    removeEventListener: () => undefined,
    getComputedStyle: (e: unknown) => {
      if (f.styleThrows) throw new Error('style read failed');
      return e === el ? (f.style ?? {}) : (styles.get(e) ?? {});
    },
  };
  childWin.parent = win;
  const c = createObscuringComposer({
    document: {
      querySelectorAll: (sel: string) => (sel === 'iframe' ? [el] : []) as never,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      body: {},
    } as never,
    window: win as never,
    isTopFrame: true,
    shadow: {
      roots: () => hostRoots,
      all: () => hostRoots,
      subscribe: () => () => undefined,
      discover: () => undefined,
      ensure: () => undefined,
    } as never,
    onCompose,
    mutationObserver: FakeMO as never,
  });
  c.start();
  const send = (areas: SecureArea[]) => {
    for (const l of listeners) l({ data: { __bugsee_secure_bubble: 1, areas }, source: childWin });
  };
  return { c, send, el, f, onCompose, mutate: () => mutate() };
}

const FIELD: SecureArea = { type: 'text', top: 10, left: 10, bottom: 60, right: 60 };
const FOCUSED: SecureArea = { ...FIELD, focused: true };
// the frame sits at (100, 40) and renders 100 x 100 on screen
const frame = (over: FrameOpts): FrameOpts => ({ left: 100, top: 40, w: 100, h: 100, ...over });
const whole = (focused = false): SecureArea => ({
  type: focused ? 'text' : 'hidden',
  top: 40,
  left: 100,
  bottom: 140,
  right: 200,
  ...(focused ? { focused: true as const } : {}),
});

describe('a frame placed by a scale or zoom is masked whole (#792)', () => {
  it.each([
    ['scale(0.5) of a 200 x 200 frame', { ow: 200, oh: 200 }],
    ['zoom 2 of a 50 x 50 frame', { ow: 50, oh: 50 }],
    ['an ancestor scale (the width alone differs)', { ow: 200, oh: 100 }],
    ['the height alone differs', { ow: 100, oh: 150 }],
  ] as const)('%s: the whole bounding rect, not the child areas', (_label, size) => {
    const s = setup(frame(size));
    s.send([FIELD]);
    expect(s.c.snapshot()).toEqual([whole()]);
  });

  it('keeps the soft-keyboard flag when a child area was focused', () => {
    const s = setup(frame({ ow: 200, oh: 200 }));
    s.send([FOCUSED]);
    expect(s.c.snapshot()).toEqual([whole(true)]);
  });

  it('a frame with no areas has nothing to mask: it adds nothing', () => {
    const s = setup(frame({ ow: 200, oh: 200 }));
    s.send([]);
    expect(s.c.snapshot()).toEqual([]);
  });

  it('a rounding difference of at most 1px is not a transform', () => {
    const s = setup(frame({ ow: 101, oh: 99 }));
    s.send([FIELD]);
    expect(s.c.snapshot()).toEqual([{ ...FIELD, top: 50, left: 110, bottom: 100, right: 160 }]);
  });

  it('a difference over 1px is', () => {
    const wide = setup(frame({ ow: 101.5, oh: 100 }));
    wide.send([FIELD]);
    expect(wide.c.snapshot()).toEqual([whole()]);
    const tall = setup(frame({ ow: 100, oh: 98.5 }));
    tall.send([FIELD]);
    expect(tall.c.snapshot()).toEqual([whole()]);
  });

  it('an element that exposes no layout size (a fake) keeps plain placement', () => {
    const s = setup(frame({}));
    s.send([FIELD]);
    expect(s.c.snapshot()).toEqual([{ ...FIELD, top: 50, left: 110, bottom: 100, right: 160 }]);
  });

  it('a child already collapsed over the cap stays one whole rect (not double counted)', () => {
    const s = setup(frame({ ow: 200, oh: 200 }));
    s.send(Array.from({ length: 1025 }, () => FIELD));
    expect(s.c.snapshot()).toEqual([whole(true)]);
  });
});

describe('a frame with its own transform that the size cannot reveal (#792)', () => {
  const same = { ow: 100, oh: 100 };

  it.each([
    ['rotate(90deg) of a square (the size is unchanged)', 'matrix(0, 1, -1, 0, 0, 0)'],
    ['a skew', 'matrix(1, 0.5, 0, 1, 0, 0)'],
    ['a vertical skew (c)', 'matrix(1, 0, 0.5, 1, 0, 0)'],
    ['a 3D matrix', 'matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1)'],
    ['an unparsable value', 'rotate(10deg)'],
    ['a non-numeric matrix', 'matrix(a, b, c, d, e, f)'],
  ] as const)('%s: masked whole', (_label, transform) => {
    const s = setup(frame({ ...same, style: { transform } }));
    s.send([FIELD]);
    expect(s.c.snapshot()).toEqual([whole()]);
  });

  it('the `rotate` property: masked whole', () => {
    const s = setup(frame({ ...same, style: { rotate: '90deg' } }));
    s.send([FIELD]);
    expect(s.c.snapshot()).toEqual([whole()]);
  });

  it.each([
    ['none', { transform: 'none', rotate: 'none' }],
    ['empty', { transform: '', rotate: '' }],
    ['a pure translate', { transform: 'matrix(1, 0, 0, 1, 20, 10)' }],
    ['an identity matrix with float noise', { transform: 'matrix(1, 0.0001, -0.0001, 1, 0, 0)' }],
    ['no style info at all', {}],
  ] as const)('%s keeps plain placement', (_label, style) => {
    const s = setup(frame({ ...same, style }));
    s.send([FIELD]);
    expect(s.c.snapshot()).toEqual([{ ...FIELD, top: 50, left: 110, bottom: 100, right: 160 }]);
  });

  it('a style read that throws fails the whole compose closed', () => {
    const s = setup(frame({ ...same, styleThrows: true }));
    s.send([FIELD]);
    expect(s.c.snapshot()).toEqual([{ type: 'hidden', top: 0, left: 0, bottom: 1e7, right: 1e7 }]);
  });
});

describe('a mirrored or turned frame is masked whole, whatever the size says (#792)', () => {
  const same = { ow: 100, oh: 100 };
  it.each([
    ['scaleX(-1)', { transform: 'matrix(-1, 0, 0, 1, 0, 0)' }],
    ['scaleY(-1)', { transform: 'matrix(1, 0, 0, -1, 0, 0)' }],
    ['rotate(180deg) / scale(-1)', { transform: 'matrix(-1, 0, 0, -1, 0, 0)' }],
    ['the scale property, one negative factor', { scale: '-1 1' }],
    ['the scale property, a single negative factor', { scale: '-1' }],
    ['the scale property, an unparsable factor', { scale: 'x y' }],
    ['the scale property, zero', { scale: '0' }],
    ['the scale property, a negative SECOND factor', { scale: '1 -1' }],
    ['a small non-zero rotate', { rotate: '0.5deg' }],
    ['a rotate that merely STARTS with a zero angle', { rotate: '0deg 5deg' }],
    ['a zero first factor in the matrix', { transform: 'matrix(0, 0, 0, 1, 0, 0)' }],
    ['a zero last factor in the matrix', { transform: 'matrix(1, 0, 0, 0, 0, 0)' }],
    ['a skew just past the threshold (0.0015)', { transform: 'matrix(1, 0.0015, 0, 1, 0, 0)' }],
    ['the other skew term just past the threshold', { transform: 'matrix(1, 0, 0.0015, 1, 0, 0)' }],
    ['a CSS motion path (offset-rotate turns the box)', { offsetPath: 'path("M0 0 L 10 10")' }],
  ] as const)('%s', (_label, style) => {
    const s = setup(frame({ ...same, style }));
    s.send([FIELD]);
    expect(s.c.snapshot()).toEqual([whole()]);
  });

  it.each([
    ['scale: none', { scale: 'none' }],
    ['scale: 1', { scale: '1' }],
    ['scale: 1 1', { scale: '1 1' }],
    ['a positive matrix scale of the right size', { transform: 'matrix(1, 0, 0, 1, 0, 0)' }],
    ['rotate: 0deg (what Tailwind rotate-0 computes to)', { rotate: '0deg' }],
    ['rotate: 0.0rad', { rotate: '0.0rad' }],
    ['rotate: 0turn', { rotate: '0turn' }],
    ['offset-path: none / empty', { offsetPath: 'none' }],
    ['an empty offset-path', { offsetPath: '' }],
  ] as const)('%s keeps plain placement', (_label, style) => {
    const s = setup(frame({ ...same, style }));
    s.send([FIELD]);
    expect(s.c.snapshot()).toEqual([{ ...FIELD, top: 50, left: 110, bottom: 100, right: 160 }]);
  });

  it('a matrix just past the skew threshold is a skew, just inside is noise', () => {
    const past = setup(frame({ ...same, style: { transform: 'matrix(1, 0.002, 0, 1, 0, 0)' } }));
    past.send([FIELD]);
    expect(past.c.snapshot()).toEqual([whole()]);
    const past2 = setup(frame({ ...same, style: { transform: 'matrix(1, 0, -0.002, 1, 0, 0)' } }));
    past2.send([FIELD]);
    expect(past2.c.snapshot()).toEqual([whole()]);
    const inside = setup(
      frame({ ...same, style: { transform: 'matrix(1, 0.0009, -0.0009, 1, 0, 0)' } }),
    );
    inside.send([FIELD]);
    expect(inside.c.snapshot()).toEqual([
      { ...FIELD, top: 50, left: 110, bottom: 100, right: 160 },
    ]);
  });
});

describe('an ANCESTOR that turns or mirrors the frame is seen too (#792)', () => {
  const same = { ow: 100, oh: 100 };
  const plain = { ...FIELD, top: 50, left: 110, bottom: 100, right: 160 };

  it.each([
    ['a 90 degree turn', { transform: 'matrix(0, 1, -1, 0, 0, 0)' }],
    ['a mirror', { transform: 'matrix(-1, 0, 0, 1, 0, 0)' }],
    ['the rotate property', { rotate: '180deg' }],
    ['the scale property, mirrored', { scale: '-1 1' }],
  ] as const)('%s, three levels up', (_label, style) => {
    const s = setup(frame({ ...same, ancestors: [{}, { transform: 'none' }, style] }));
    s.send([FIELD]);
    expect(s.c.snapshot()).toEqual([whole()]);
  });

  it('a slotted frame is placed by its SLOT: a rotated wrapper in the shadow tree is seen', () => {
    const s = setup(frame({ ...same, viaSlot: true, ancestors: [{ rotate: '180deg' }] }));
    s.send([FIELD]);
    expect(s.c.snapshot()).toEqual([whole()]);
  });

  it('a replaced Set.prototype.has does not make every parent a shadow host (#907)', () => {
    const s = setup(frame({ ...same, ancestors: [{}] }));
    const has = Set.prototype.has;
    try {
      Set.prototype.has = () => true;
      s.send([FIELD]);
      expect(s.c.snapshot()).toEqual([plain]);
    } finally {
      Set.prototype.has = has;
    }
  });

  it('a closed host further UP the chain (its light child is an ancestor, not the frame) fails closed too', () => {
    const s = setup(frame({ ...same, closedHostAt: 2, ancestors: [{}, {}, {}] }));
    s.send([FIELD]);
    expect(s.c.snapshot()).toEqual([whole()]);
  });

  it('a slotted frame whose light host is a KNOWN (open) shadow host is placed by its slot, not failed closed', () => {
    const s = setup(frame({ ...same, viaSlot: true, slotHostKnown: true, ancestors: [{}] }));
    s.send([FIELD]);
    expect(s.c.snapshot()).toEqual([plain]);
  });

  it('an SVG ancestor (WebKit reports none for its transform attribute) fails closed', () => {
    const s = setup(frame({ ...same, ancestors: [{}, {}], svgAt: 1 }));
    s.send([FIELD]);
    expect(s.c.snapshot()).toEqual([whole()]);
  });

  it('a document root with a named-access `host` is NOT a shadow host', () => {
    const s = setup(frame({ ...same, docHost: true }));
    s.send([FIELD]);
    expect(s.c.snapshot()).toEqual([plain]);
  });

  it('crosses a shadow root through its host', () => {
    const s = setup(frame({ ...same, viaShadowHost: true, ancestors: [{ rotate: '90deg' }] }));
    s.send([FIELD]);
    expect(s.c.snapshot()).toEqual([whole()]);
  });

  it('benign ancestors (translate, identity, scale 1) keep plain placement', () => {
    const s = setup(
      frame({
        ...same,
        ancestors: [
          { transform: 'matrix(1, 0, 0, 1, 30, 30)' },
          { transform: 'none', scale: '1' },
          {},
        ],
      }),
    );
    s.send([FIELD]);
    expect(s.c.snapshot()).toEqual([plain]);
  });

  it('stops at the document root', () => {
    const s = setup(frame({ ...same, ancestors: [{}] }));
    s.send([FIELD]);
    expect(s.c.snapshot()).toEqual([plain]);
  });

  it('reads MAX_TRANSFORM_DEPTH (64) nodes: the rotated one at depth 63 is seen', () => {
    const chain = [...Array.from({ length: 62 }, () => ({})), { rotate: '90deg' }];
    const s = setup(frame({ ...same, ancestors: chain }));
    s.send([FIELD]);
    expect(s.c.snapshot()).toEqual([whole()]);
  });

  it('a plain chain that ends within the cap (frame + 63 ancestors) is placed normally', () => {
    const s = setup(frame({ ...same, ancestors: Array.from({ length: 63 }, () => ({})) }));
    s.send([FIELD]);
    expect(s.c.snapshot()).toEqual([plain]);
  });

  it('a chain deeper than the cap fails CLOSED (a turn beyond it could not be seen)', () => {
    const s = setup(frame({ ...same, ancestors: Array.from({ length: 64 }, () => ({})) }));
    s.send([FIELD]);
    expect(s.c.snapshot()).toEqual([whole()]);
  });

  it('a frame in the light DOM of a CLOSED shadow root (no assignedSlot) fails closed', () => {
    const s = setup(frame({ ...same, closedHost: true, ancestors: [{}] }));
    s.send([FIELD]);
    expect(s.c.snapshot()).toEqual([whole()]);
  });
});

describe('the layout signature sees a transform change that leaves the rect alone (#792)', () => {
  it('a rotate(90deg) on a square re-posts the areas as a whole-frame mask', () => {
    const s = setup(frame({ ow: 100, oh: 100 }));
    s.send([FIELD]);
    s.mutate(); // settles the baseline (a bubble forgets it)
    s.onCompose.mockClear();
    s.mutate();
    expect(s.onCompose).not.toHaveBeenCalled(); // nothing changed
    s.f.style = { transform: 'matrix(0, 1, -1, 0, 0, 0)' };
    s.mutate();
    expect(s.onCompose).toHaveBeenCalledTimes(1);
    expect(s.onCompose.mock.calls[0]?.[0]).toEqual([whole()]);
  });

  it('a scale that settles back re-posts the plain placement', () => {
    const s = setup(frame({ ow: 200, oh: 200 }));
    s.send([FIELD]);
    s.mutate();
    s.onCompose.mockClear();
    s.f.ow = 100;
    s.f.oh = 100;
    s.mutate();
    expect(s.onCompose).toHaveBeenCalledTimes(1);
    expect(s.onCompose.mock.calls[0]?.[0]).toEqual([
      { ...FIELD, top: 50, left: 110, bottom: 100, right: 160 },
    ]);
  });
});

describe('the transform walk is cheap on the sampling path (#792)', () => {
  it('builds the shadow-host set ONCE per pass however many frames there are', () => {
    let hostReads = 0;
    const roots = [
      {
        querySelectorAll: () => [],
        get host() {
          hostReads++;
          return {};
        },
      },
    ];
    const hostWin: Record<string, unknown> = {
      parent: { postMessage: vi.fn() },
      addEventListener: (t: string, l: (e: unknown) => void) => {
        if (t === 'message') listeners.add(l);
      },
      removeEventListener: () => undefined,
      getComputedStyle: () => ({}),
    };
    const wins = [{ parent: hostWin }, { parent: hostWin }, { parent: hostWin }];
    const els = wins.map((w) => ({
      contentWindow: w,
      parentElement: {},
      getBoundingClientRect: () => ({ top: 0, left: 0, bottom: 100, right: 100 }),
    }));
    const listeners = new Set<(e: unknown) => void>();
    let mutate: () => void = () => undefined;
    class FakeMO {
      constructor(cb: () => void) {
        mutate = cb;
      }
      observe = () => undefined;
      disconnect = () => undefined;
    }
    const c = createObscuringComposer({
      document: {
        querySelectorAll: (sel: string) => (sel === 'iframe' ? els : []) as never,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        body: {},
      } as never,
      window: hostWin as never,
      isTopFrame: true,
      shadow: {
        roots: () => roots,
        all: () => roots,
        subscribe: () => () => undefined,
        discover: () => undefined,
        ensure: () => undefined,
      } as never,
      mutationObserver: FakeMO as never,
    });
    c.start();
    // frames 0 and 1 have areas, frame 2 sent an empty bubble
    const send = (i: number, areas: SecureArea[]) => {
      for (const l of listeners) l({ data: { __bugsee_secure_bubble: 1, areas }, source: wins[i] });
    };
    send(0, [FIELD]);
    send(1, [FIELD]);
    send(2, []);
    hostReads = 0;
    c.snapshot(); // one compose pass over 2 frames with areas
    expect(hostReads).toBe(1);
    hostReads = 0;
    mutate(); // one signature pass (+ a compose when it changed)
    expect(hostReads).toBeLessThanOrEqual(2); // once for the signature, at most once more for the compose it triggers
  });
});

describe('the host set is fresh on every pass (#792)', () => {
  it('a closed host attached BETWEEN two passes masks the frame whole on the second', () => {
    const lightHost = { lightHost: true };
    const hostRoots: Array<{ host: unknown; querySelectorAll(): unknown[] }> = [];
    const childWin: { parent?: unknown } = {};
    const el: Record<string, unknown> = {
      contentWindow: childWin,
      parentElement: lightHost, // no assignedSlot: the child of a host
      offsetWidth: 100,
      offsetHeight: 100,
      getBoundingClientRect: () => ({ top: 40, left: 100, bottom: 140, right: 200 }),
    };
    const listeners = new Set<(e: unknown) => void>();
    const hostWin: Record<string, unknown> = {
      parent: { postMessage: vi.fn() },
      addEventListener: (t: string, l: (e: unknown) => void) => {
        if (t === 'message') listeners.add(l);
      },
      removeEventListener: () => undefined,
      getComputedStyle: () => ({}),
    };
    childWin.parent = hostWin;
    const c = createObscuringComposer({
      document: {
        querySelectorAll: (sel: string) => (sel === 'iframe' ? [el] : []) as never,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        body: {},
      } as never,
      window: hostWin as never,
      isTopFrame: true,
      shadow: {
        roots: () => hostRoots,
        all: () => hostRoots,
        subscribe: () => () => undefined,
        discover: () => undefined,
        ensure: () => undefined,
      } as never,
      mutationObserver: undefined,
    });
    c.start();
    for (const l of listeners) {
      l({ data: { __bugsee_secure_bubble: 1, areas: [FIELD] }, source: childWin });
    }
    // first pass: no closed root yet, the frame is placed normally
    expect(c.snapshot()).toEqual([{ ...FIELD, top: 50, left: 110, bottom: 100, right: 160 }]);
    // a closed root is attached to the child's light host
    hostRoots.push({ host: lightHost, querySelectorAll: () => [] });
    expect(c.snapshot()).toEqual([whole()]);
  });
});

describe('a frame with no areas is not walked for the signature either (#792)', () => {
  it('a transform change on a frame that holds nothing to mask does not re-post', () => {
    const s = setup(frame({ ow: 100, oh: 100 }));
    s.send([]);
    s.mutate(); // settles the baseline
    s.onCompose.mockClear();
    s.f.style = { rotate: '90deg' };
    s.mutate();
    expect(s.onCompose).not.toHaveBeenCalled();
  });
});
