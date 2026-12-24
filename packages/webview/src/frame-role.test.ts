import { describe, expect, it, vi } from 'vitest';
import { isTopFrame } from './frame-role';

describe('isTopFrame', () => {
  const win = (): { top?: unknown; self?: unknown } => {
    const w: { top?: unknown; self?: unknown } = {};
    w.self = w;
    return w;
  };

  it('no window at all is the top frame', () => {
    expect(isTopFrame(undefined)).toBe(true);
  });

  it('a window with no `top` is the top frame', () => {
    expect(isTopFrame(win())).toBe(true);
  });

  it('top === the window is the top frame; top elsewhere is a sub-frame', () => {
    const w = win();
    w.top = w;
    expect(isTopFrame(w)).toBe(true);
    w.top = { other: true };
    expect(isTopFrame(w)).toBe(false);
  });

  it('is decided by the window itself, never by `self` (which page script can replace)', () => {
    const sub = win();
    sub.top = { other: true };
    sub.self = sub.top; // page script set `self = top` in a sub-frame: still a sub-frame
    expect(isTopFrame(sub)).toBe(false);
    const top = win();
    top.top = top;
    top.self = {}; // ... and `self = {}` in the top frame: still the top frame
    expect(isTopFrame(top)).toBe(true);
  });

  it('an unreadable relationship counts as the top frame and is reported once', () => {
    const onError = vi.fn();
    const w = {
      get top(): never {
        throw new Error('cross-origin');
      },
    };
    expect(isTopFrame(w, onError)).toBe(true);
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]?.[0] as Error).message).toBe('cross-origin');
  });

  it('a throwing onError, or none, never escapes', () => {
    const w = {
      get top(): never {
        throw new Error('cross-origin');
      },
    };
    expect(
      isTopFrame(w, () => {
        throw new Error('sink');
      }),
    ).toBe(true);
    expect(isTopFrame(w)).toBe(true);
  });
});
