import { describe, expect, it, vi } from 'vitest';
import { createObscuringComposer } from './obscuring-composer';
import {
  FAIL_CLOSED_AREA,
  FAIL_CLOSED_FOCUSED_AREA,
  SECURE_INPUT_SELECTOR,
} from './obscuring-source';

// #785: a composer whose start() failed AFTER the source attached (a page-patched `window.addEventListener('message')`
// throws, the MutationObserver is already observing) must stay fail-closed: no child bubble can ever arrive, so the
// frame's own rects alone would leave every sub-frame unmasked.

const el = { getBoundingClientRect: () => ({ top: 1, left: 1, bottom: 2, right: 2 }) };

function setup(opts: { isTopFrame?: boolean; focused?: boolean } = {}) {
  let mutate: () => void = () => undefined;
  class FakeMO {
    constructor(cb: () => void) {
      mutate = cb;
    }
    observe = () => undefined;
    disconnect = () => undefined;
  }
  let messageBroken = true;
  const onCompose = vi.fn();
  const postMessage = vi.fn();
  const onError = vi.fn();
  const focused = { current: opts.focused === true };
  const doc = {
    querySelectorAll: (sel: string) => (sel === SECURE_INPUT_SELECTOR ? [el] : []) as never,
    get activeElement() {
      return focused.current ? el : null;
    },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    body: {},
  } as never;
  const win = {
    addEventListener: (type: string) => {
      if (type === 'message' && messageBroken) {
        throw new Error('page patched addEventListener');
      }
    },
    removeEventListener: () => undefined,
    scrollX: 0,
    scrollY: 0,
    parent: { postMessage },
  } as never;
  const c = createObscuringComposer({
    document: doc,
    window: win,
    isTopFrame: opts.isTopFrame ?? true,
    onCompose,
    mutationObserver: FakeMO as never,
    onError,
  });
  return {
    c,
    onCompose,
    postMessage,
    onError,
    mutate: () => mutate(),
    focused,
    repair: () => {
      messageBroken = false;
    },
  };
}

describe('a composer whose start() failed stays fail-closed (#785)', () => {
  it('top frame: the whole-frame rect survives a DOM mutation, and a later one', () => {
    const s = setup();
    s.c.start();
    expect(s.onCompose).toHaveBeenLastCalledWith([FAIL_CLOSED_AREA]);
    s.onCompose.mockClear();
    s.mutate();
    s.mutate();
    expect(s.onCompose).toHaveBeenCalled();
    for (const call of s.onCompose.mock.calls) {
      expect(call[0]).toEqual([FAIL_CLOSED_AREA]);
    }
    expect(s.c.snapshot()).toEqual([FAIL_CLOSED_AREA]);
  });

  it('sub-frame: the bubble stays the whole-frame rect after a mutation', () => {
    const s = setup({ isTopFrame: false });
    s.c.start();
    s.postMessage.mockClear();
    s.mutate();
    expect(s.postMessage).toHaveBeenCalled();
    for (const call of s.postMessage.mock.calls) {
      expect(call[0]).toEqual({
        __bugsee_secure_bubble: 1,
        n: expect.any(String),
        q: expect.any(Number),
        areas: [FAIL_CLOSED_AREA],
      });
    }
  });

  it('keeps the keyboard signal: a focused own field before the mutation stays claimed', () => {
    const s = setup({ focused: true });
    s.c.start();
    s.mutate();
    expect(s.onCompose).toHaveBeenLastCalledWith([FAIL_CLOSED_FOCUSED_AREA]);
    expect(s.c.snapshot()).toEqual([FAIL_CLOSED_FOCUSED_AREA]);
  });

  it('follows the focus after the failed start: focus then blur flips the keyboard signal', () => {
    const s = setup();
    s.c.start();
    s.focused.current = true;
    s.mutate();
    expect(s.onCompose).toHaveBeenLastCalledWith([FAIL_CLOSED_FOCUSED_AREA]);
    expect(s.c.snapshot()).toEqual([FAIL_CLOSED_FOCUSED_AREA]);
    s.focused.current = false;
    s.mutate();
    expect(s.onCompose).toHaveBeenLastCalledWith([FAIL_CLOSED_AREA]);
    expect(s.c.snapshot()).toEqual([FAIL_CLOSED_AREA]);
  });

  it('refresh() also answers with the whole-frame rect', () => {
    const s = setup();
    s.c.start();
    s.onCompose.mockClear();
    s.c.refresh();
    expect(s.onCompose).toHaveBeenLastCalledWith([FAIL_CLOSED_AREA]);
  });

  it('a successful restart lifts the fail-closed state', () => {
    const s = setup();
    s.c.start();
    s.repair();
    s.c.start();
    s.onCompose.mockClear();
    s.mutate();
    expect(s.onCompose).toHaveBeenLastCalledWith([
      { type: 'text', top: 1, left: 1, bottom: 2, right: 2 },
    ]);
  });
});
