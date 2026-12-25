import { describe, expect, it, vi } from 'vitest';
import { createObscuringComposer } from './obscuring-composer';
import { FAIL_CLOSED_AREA } from './obscuring-source';
import type { SecureArea } from './protocol';

// #793: a placed child's areas are CLIPPED to its frame rectangle (a nested fail-closed 1e7 area must not blank the page).
// (setup shared in shape with the #783 test.)
// #783: a child's rects are relative to its CONTENT viewport, which starts inside the frame element's border and
// padding. Translating by the border-box left/top alone leaves a strip of the sensitive field unmasked on the
// border/padding side. The content origin is the border-box origin + computed border + padding (both fractional).

type Style = {
  borderLeftWidth?: string;
  borderTopWidth?: string;
  paddingLeft?: string;
  paddingTop?: string;
};
type FrameOpts = {
  top?: number;
  left?: number;
  style?: Style;
  w?: number;
  h?: number;
  rect?: { top: number; left: number; bottom: number; right: number };
};

function setup(opts: { frame: FrameOpts; styleThrows?: boolean; noStyleApi?: boolean }) {
  const listeners = new Set<(e: unknown) => void>();
  const childWin = {};
  const f = { ...opts.frame };
  let mutate: () => void = () => undefined;
  class FakeMO {
    constructor(cb: () => void) {
      mutate = cb;
    }
    observe = () => undefined;
    disconnect = () => undefined;
  }
  const el = {
    contentWindow: childWin,
    getBoundingClientRect: () =>
      f.rect ?? {
        top: f.top ?? 0,
        left: f.left ?? 0,
        bottom: (f.top ?? 0) + (f.h ?? 100),
        right: (f.left ?? 0) + (f.w ?? 100),
      },
  };
  const win: Record<string, unknown> = {
    parent: { postMessage: vi.fn() },
    addEventListener: (t: string, l: (e: unknown) => void) => {
      if (t === 'message') listeners.add(l);
    },
    removeEventListener: () => undefined,
  };
  if (!opts.noStyleApi) {
    win.getComputedStyle = () => {
      if (opts.styleThrows) throw new Error('style read failed');
      return f.style ?? {};
    };
  }
  const onCompose = vi.fn();
  const c = createObscuringComposer({
    document: {
      querySelectorAll: (sel: string) => (sel === 'iframe' ? [el] : []) as never,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      body: {},
    } as never,
    window: win as never,
    isTopFrame: true,
    onCompose,
    mutationObserver: FakeMO as never,
  });
  c.start();
  const send = (areas: SecureArea[]) => {
    for (const l of listeners) l({ data: { __bugsee_secure_bubble: 1, areas }, source: childWin });
  };
  return { c, send, f, onCompose, mutate: () => mutate() };
}

const area = (
  top: number,
  left: number,
  bottom: number,
  right: number,
  focused = false,
): SecureArea => ({
  type: 'text',
  top,
  left,
  bottom,
  right,
  ...(focused ? { focused: true as const } : {}),
});

describe('a placed child area is clipped to its frame rectangle (#793)', () => {
  // frame at (100,40): border box left 100..200, top 40..140
  it('a nested fail-closed (1e7) area becomes exactly the frame rect and keeps focused', () => {
    const s = setup({ frame: { left: 100, top: 40 } });
    s.send([area(0, 0, 1e7, 1e7, true)]);
    expect(s.c.snapshot()).toEqual([area(40, 100, 140, 200, true)]);
  });

  it('a plain hidden whole-frame area keeps its type', () => {
    const s = setup({ frame: { left: 100, top: 40 } });
    s.send([{ type: 'hidden', top: 0, left: 0, bottom: 1e7, right: 1e7 }]);
    expect(s.c.snapshot()).toEqual([
      { type: 'hidden', top: 40, left: 100, bottom: 140, right: 200 },
    ]);
  });

  it('an area partly outside is clipped on every side', () => {
    const s = setup({ frame: { left: 100, top: 40 } });
    s.send([area(-20, -30, 50, 40), area(80, 70, 500, 500)]);
    expect(s.c.snapshot()).toEqual([area(40, 100, 90, 140), area(120, 170, 140, 200)]);
  });

  it('an area fully outside (each side) is dropped', () => {
    const s = setup({ frame: { left: 100, top: 40 } });
    s.send([
      area(-50, 10, -10, 50), // above
      area(110, 10, 150, 50), // below
      area(10, -50, 50, -10), // left
      area(10, 110, 50, 150), // right
    ]);
    expect(s.c.snapshot()).toEqual([]);
  });

  it('an area inside is untouched, and clipping is to the CONTENT origin (border + padding) on left/top', () => {
    const s = setup({
      frame: { left: 100, top: 40, style: { borderLeftWidth: '2px', borderTopWidth: '3px' } },
    });
    s.send([area(-100, -100, 1e7, 1e7), area(10, 10, 20, 20)]);
    expect(s.c.snapshot()).toEqual([area(43, 102, 140, 200), area(53, 112, 63, 122)]);
  });

  it('output never exceeds the frame rect, whatever the child sends', () => {
    const s = setup({ frame: { left: 100.4, top: 40.4 } });
    s.send([area(-1e9, -1e9, 1e9, 1e9), area(5, 5, 1e7, 5)]);
    for (const a of s.c.snapshot()) {
      expect(a.left).toBeGreaterThanOrEqual(100);
      expect(a.top).toBeGreaterThanOrEqual(40);
      expect(a.right).toBeLessThanOrEqual(201);
      expect(a.bottom).toBeLessThanOrEqual(141);
    }
  });

  it('a zero-size frame (display:none) drops everything, including a nested fail-closed area', () => {
    const s = setup({ frame: { left: 100, top: 40, w: 0, h: 0 } });
    s.send([area(0, 0, 1e7, 1e7, true), area(0, 0, 5, 5)]);
    expect(s.c.snapshot()).toEqual([]);
  });

  it('a frame rect that is NOT finite cannot clip: the areas are kept (never silently dropped) and an overflow fails closed', () => {
    const s = setup({
      frame: { rect: { top: Number.NaN, left: 0, bottom: 100, right: 100 } },
    });
    s.send([area(1, 1, 2, 2)]);
    expect(s.c.snapshot()).toEqual([FAIL_CLOSED_AREA]);
  });

  it('an INVERTED frame rect cannot clip either: the placed area is kept as is', () => {
    const inverted = setup({ frame: { rect: { top: 40, left: 100, bottom: 30, right: 200 } } });
    inverted.send([area(1, 1, 2, 2)]);
    expect(inverted.c.snapshot()).toEqual([area(41, 101, 42, 102)]);
    const flipped = setup({ frame: { rect: { top: 40, left: 100, bottom: 140, right: 90 } } });
    flipped.send([area(1, 1, 2, 2)]);
    expect(flipped.c.snapshot()).toEqual([area(41, 101, 42, 102)]);
  });
});
