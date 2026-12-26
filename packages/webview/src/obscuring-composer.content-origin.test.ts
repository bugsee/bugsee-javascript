import { describe, expect, it, vi } from 'vitest';
import { createObscuringComposer } from './obscuring-composer';
import { FAIL_CLOSED_AREA } from './obscuring-source';
import type { SecureArea } from './protocol';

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
};

function setup(opts: { frame: FrameOpts; styleThrows?: boolean; noStyleApi?: boolean }) {
  const listeners = new Set<(e: unknown) => void>();
  const childWin: { parent?: unknown } = {};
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
    getBoundingClientRect: () => ({
      top: f.top ?? 0,
      left: f.left ?? 0,
      bottom: (f.top ?? 0) + 100,
      right: (f.left ?? 0) + 100,
    }),
  };
  const win: Record<string, unknown> = {
    parent: { postMessage: vi.fn() },
    addEventListener: (t: string, l: (e: unknown) => void) => {
      if (t === 'message') listeners.add(l);
    },
    removeEventListener: () => undefined,
  };
  childWin.parent = win;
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

const FIELD: SecureArea = { type: 'text', top: 10, left: 10, bottom: 60, right: 60 };
const at = (top: number, left: number, size = 50): SecureArea => ({
  type: 'text',
  top,
  left,
  bottom: top + size,
  right: left + size,
});

describe('a child area is placed from the frame content origin (border + padding), not the border-box origin', () => {
  it('a 2 px border shifts the child by 2 on both axes', () => {
    const s = setup({
      frame: { left: 100, top: 40, style: { borderLeftWidth: '2px', borderTopWidth: '2px' } },
    });
    s.send([FIELD]);
    expect(s.c.snapshot()).toEqual([at(52, 112)]);
  });

  it('padding (computed) adds to the border, independently per axis', () => {
    const s = setup({
      frame: {
        left: 100,
        top: 40,
        style: {
          borderLeftWidth: '2px',
          borderTopWidth: '3px',
          paddingLeft: '5px',
          paddingTop: '7px',
        },
      },
    });
    s.send([FIELD]);
    expect(s.c.snapshot()).toEqual([at(60, 117)]); // top 40+3+7+10, left 100+2+5+10
  });

  it('the computed (fractional) border is used, not the rounded clientLeft: a 2.333px border at left 100.3', () => {
    const s = setup({
      frame: { left: 100.3, top: 40, style: { borderLeftWidth: '2.333px' } },
    });
    s.send([FIELD]);
    // true origin 102.633, field 112.633..162.633: the mask must COVER it
    expect(s.c.snapshot()).toEqual([{ type: 'text', top: 50, left: 112, bottom: 100, right: 163 }]);
  });

  it('rounds OUTWARD: left/top floor, right/bottom ceil, so the mask never ends inside the field', () => {
    const s = setup({ frame: { left: 100.3, top: 40.6 } });
    s.send([FIELD]);
    // field 110.3..160.3 x 50.6..100.6
    expect(s.c.snapshot()).toEqual([{ type: 'text', top: 50, left: 110, bottom: 101, right: 161 }]);
  });

  it('fractional insets are exact, then rounded outward', () => {
    const s = setup({
      frame: {
        left: 100.5,
        top: 40.5,
        style: { borderLeftWidth: '1px', borderTopWidth: '1px', paddingLeft: '0.75px' },
      },
    });
    s.send([FIELD]);
    // origin 102.25 / 41.5: field 112.25..162.25 x 51.5..101.5
    expect(s.c.snapshot()).toEqual([{ type: 'text', top: 51, left: 112, bottom: 102, right: 163 }]);
  });

  it('no inset information (a fake frame, no getComputedStyle): the border-box origin, as before', () => {
    const s = setup({ frame: { left: 100, top: 40 }, noStyleApi: true });
    s.send([FIELD]);
    expect(s.c.snapshot()).toEqual([at(50, 110)]);
  });

  it('an unparsable border or padding (auto, empty, NaN, Infinity, thin/medium keywords) counts as 0', () => {
    for (const bad of ['auto', '', 'NaNpx', 'Infinitypx', 'medium', undefined]) {
      const s = setup({
        frame: {
          left: 100,
          top: 40,
          style: { borderLeftWidth: bad, borderTopWidth: bad, paddingLeft: bad, paddingTop: bad },
        },
      });
      s.send([FIELD]);
      expect(s.c.snapshot()).toEqual([at(50, 110)]);
    }
  });

  it('a collapsed (over-cap) child keeps the border-box rect: it IS the frame', () => {
    const s = setup({
      frame: { left: 100, top: 40, style: { borderLeftWidth: '2px', borderTopWidth: '2px' } },
    });
    s.send(Array.from({ length: 1025 }, () => FIELD));
    expect(s.c.snapshot()).toEqual([
      { type: 'text', top: 40, left: 100, bottom: 140, right: 200, focused: true },
    ]);
  });

  it('a style read that throws fails the compose closed', () => {
    const s = setup({ frame: { left: 100, top: 40 }, styleThrows: true });
    s.send([FIELD]);
    expect(s.c.snapshot()).toEqual([FAIL_CLOSED_AREA]);
  });
});

describe('an inset-only change (the border-box did not move) refreshes the masks', () => {
  it('a growing border re-posts the composed areas', () => {
    const s = setup({
      frame: { left: 100, top: 40, style: { borderLeftWidth: '1px', borderTopWidth: '1px' } },
    });
    s.send([FIELD]);
    s.mutate(); // settles the baseline (a bubble forgets it)
    s.onCompose.mockClear();
    s.mutate();
    expect(s.onCompose).not.toHaveBeenCalled(); // nothing changed
    s.f.style = { borderLeftWidth: '4px', borderTopWidth: '1px' };
    s.mutate();
    expect(s.onCompose).toHaveBeenCalledTimes(1);
    expect(s.onCompose.mock.calls[0]?.[0]).toEqual([at(51, 114)]);
  });

  it('a padding change re-posts them too', () => {
    const s = setup({ frame: { left: 100, top: 40, style: { paddingTop: '2px' } } });
    s.send([FIELD]);
    s.mutate();
    s.onCompose.mockClear();
    s.f.style = { paddingTop: '9px' };
    s.mutate();
    expect(s.onCompose).toHaveBeenCalledTimes(1);
    expect(s.onCompose.mock.calls[0]?.[0]).toEqual([at(59, 110)]);
  });
});
