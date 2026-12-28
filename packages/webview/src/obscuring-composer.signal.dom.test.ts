// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createObscuringChannel } from './obscuring-channel';
import { createObscuringComposer } from './obscuring-composer';
import { FAIL_CLOSED_FOCUSED_AREA } from './obscuring-source';
import type { SecureArea } from './protocol';
import { getShadowTracker } from './shadow-roots';

// #962: the top composer while a `secure` signal is unanswered.
getShadowTracker();

const made: Array<{ stop(): void }> = [];
afterEach(() => {
  for (const c of made.splice(0)) c.stop();
  document.body.innerHTML = '';
  delete (document as unknown as Record<string, unknown>).activeElement;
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
const compose = (extra: Record<string, unknown> = {}) => {
  const out = { skipping: false };
  const pushed: SecureArea[][] = [];
  const signal = {
    skip: vi.fn(() => out.skipping),
    out: () => out.skipping,
    clear: vi.fn(() => {
      out.skipping = false;
    }),
    pulled: vi.fn(() => {
      out.skipping = false;
    }),
  };
  const c = createObscuringComposer({
    document: document as never,
    window: window as never,
    isTopFrame: true,
    onCompose: (a) => {
      pushed.push(a);
    },
    maskSilentFrames: true,
    signal,
    ...extra,
  });
  made.push(c);
  c.start();
  return { c, pushed, signal, out };
};
const later = () => new Promise((r) => setTimeout(r, 20));
/** Focus moved away from a frame: only the window hears it. */
const focusMoves = async () => {
  window.dispatchEvent(new Event('focus'));
  await later();
};
/** Which element has the focus, with NO event: moving into a cross-origin frame raises none on this document. */
const activate = (el: Element | null) => {
  Object.defineProperty(document, 'activeElement', { value: el, configurable: true });
};

describe('the top composer under an unanswered signal (#962)', () => {
  it('neither composes nor posts for a report that arrives then', () => {
    const { el, win } = crossOrigin();
    const rectRead = vi.spyOn(el as HTMLElement, 'getBoundingClientRect');
    const t = compose();
    const posted = t.pushed.length;
    t.out.skipping = true;
    rectRead.mockClear();
    bubble(win, [{ type: 'text', top: 1, left: 1, bottom: 2, right: 2 }]);
    expect(t.pushed).toHaveLength(posted);
    expect(rectRead).not.toHaveBeenCalled();
    expect(t.c.snapshot()).toEqual([{ type: 'text', top: 53, left: 43, bottom: 54, right: 44 }]);
    expect(t.signal.pulled).toHaveBeenCalledTimes(1);
  });

  it('leaves no mark after a push that answers for a failed compose', () => {
    const { el, win } = crossOrigin();
    const onCompose = vi.fn();
    const t = compose({ onCompose });
    vi.spyOn(el as HTMLElement, 'getBoundingClientRect').mockImplementation(() => {
      throw new Error('rect');
    });
    onCompose.mockClear();
    t.signal.clear.mockClear();
    bubble(win, [{ type: 'text', top: 1, left: 1, bottom: 2, right: 2 }]);
    expect(onCompose).toHaveBeenCalledTimes(1);
    expect(onCompose.mock.calls[0]?.[0]).toMatchObject([{ bottom: expect.any(Number) }]);
    expect(t.signal.clear).toHaveBeenCalled();
    expect(t.signal.clear.mock.invocationCallOrder.at(-1)).toBeGreaterThan(
      onCompose.mock.invocationCallOrder[0] as number,
    );
  });

  it('a child frame asks no signal', () => {
    const t = compose({ isTopFrame: false, maskSilentFrames: false });
    t.c.snapshot();
    t.c.refresh();
    expect(t.signal.skip).not.toHaveBeenCalled();
  });

  it('refresh() posts while a signal is out, and leaves none behind', () => {
    const t = compose();
    const posted = t.pushed.length;
    t.out.skipping = true;
    t.signal.clear.mockClear();
    t.c.refresh();
    expect(t.pushed.length).toBe(posted + 1);
    expect(t.signal.clear).toHaveBeenCalledTimes(2);
  });

  it('a focused frame the PULL told native of is noticed when the focus leaves it', async () => {
    const { el } = crossOrigin();
    const t = compose();
    activate(el); // no window event: nothing but the pull reports it
    expect(t.c.snapshot().at(-1)?.focused).toBe(true);
    const posted = t.pushed.length;
    activate(null);
    await focusMoves();
    expect(t.pushed.length).toBe(posted + 1);
  });

  it('a pull that shows no focused field resets the baseline', async () => {
    const { el } = crossOrigin();
    const t = compose();
    activate(el);
    await focusMoves();
    activate(null);
    t.c.snapshot(); // unfocused now
    activate(el);
    const posted = t.pushed.length;
    await focusMoves();
    expect(t.pushed.length).toBe(posted + 1);
  });

  it('a fail-closed answer that claims the focus sets the baseline too', async () => {
    const { el, win } = crossOrigin();
    const t = compose();
    t.out.skipping = true; // the report below is left to the pull
    bubble(win, [{ type: 'text', top: 1, left: 1, bottom: 2, right: 2, focused: true }]);
    activate(el);
    const real = el.getBoundingClientRect;
    (el as HTMLElement).getBoundingClientRect = () => {
      throw new Error('broken');
    };
    expect(t.c.snapshot()).toEqual([FAIL_CLOSED_FOCUSED_AREA]);
    (el as HTMLElement).getBoundingClientRect = real;
    activate(null);
    const posted = t.pushed.length;
    await focusMoves();
    expect(t.pushed.length).toBe(posted + 1);
  });

  it('without a signal a pull leaves the focus baseline as before', async () => {
    const { el } = crossOrigin();
    const t = compose({ signal: undefined });
    activate(el);
    t.c.snapshot();
    activate(null);
    const posted = t.pushed.length;
    await focusMoves();
    expect(t.pushed).toHaveLength(posted);
  });
});

describe('a pull does what emit() does after its gate', () => {
  // One test on purpose: whoever gives emit() a further duty past the gate adds it here and to snapshot().
  it('focus baseline, repeat-empty record, removed frames, sandbox flag, failure episode', async () => {
    const reported = crossOrigin();
    const errors: unknown[] = [];
    const t = compose({ maskSilentFrames: false, onError: (e: unknown) => errors.push(e) });
    bubble(reported.win, [{ type: 'text', top: 1, left: 1, bottom: 2, right: 2 }]);
    t.out.skipping = true;

    // a frame removed: its areas are dropped by the pull, not kept for a frame that takes the window again
    reported.el.remove();
    (reported.win as { closed?: boolean }).closed = true; // a removed frame's window is closed
    expect(t.c.snapshot()).toEqual([]);
    delete (reported.win as { closed?: boolean }).closed;
    document.body.appendChild(reported.el);
    expect(t.c.snapshot()).toEqual([]);

    // an empty set native pulled is one it has: the same set again is held back, not posted at once
    const posted = t.pushed.length;
    bubble(reported.win, []);
    expect(t.pushed).toHaveLength(posted);
    await new Promise((r) => setTimeout(r, 300));

    // a sandboxed frame that arrived meanwhile: a focus move into it is looked at
    t.out.skipping = true;
    const boxed = crossOrigin();
    boxed.el.setAttribute('sandbox', '');
    t.c.snapshot();
    const before = t.pushed.length;
    activate(boxed.el);
    await focusMoves();
    expect(t.pushed.length).toBe(before + 1);

    // the focus the pull reported is the baseline: leaving it is a change
    activate(null);
    await focusMoves();
    activate(boxed.el);
    t.c.snapshot();
    const claimed = t.pushed.length;
    activate(null);
    await focusMoves();
    expect(t.pushed.length).toBe(claimed + 1);

    // a pull that works ends a failure episode: the next failure is reported again
    const rect = boxed.el.getBoundingClientRect;
    const broken = () => {
      throw new Error('broken');
    };
    (boxed.el as HTMLElement).getBoundingClientRect = broken;
    t.c.snapshot();
    (boxed.el as HTMLElement).getBoundingClientRect = rect;
    t.c.snapshot();
    (boxed.el as HTMLElement).getBoundingClientRect = broken;
    t.c.snapshot();
    expect(errors).toHaveLength(2);
  });
});

describe('fifty frames reporting in one go', () => {
  it('make one signal and no composing before the pull', async () => {
    const frames = Array.from({ length: 50 }, () => crossOrigin());
    const posts: string[] = [];
    let seq = 0;
    const channel = createObscuringChannel({
      bridge: { available: true, post: (raw: string) => posts.push(raw) } as never,
      document: document as never,
      window: window as never,
      seq: () => seq++,
      skipWhileSignalled: true,
    });
    made.push(channel);
    await later(); // the page's first timer ran
    channel.start(); // the first list is the one signal
    const reads = frames.map(({ el }) => vi.spyOn(el as HTMLElement, 'getBoundingClientRect'));
    for (const { win } of frames) {
      bubble(win, [{ type: 'text', top: 1, left: 1, bottom: 2, right: 2 }]);
    }
    expect(posts).toHaveLength(1);
    expect(reads.reduce((n, spy) => n + spy.mock.calls.length, 0)).toBe(0);
    expect(JSON.parse(channel.snapshot())).toHaveLength(50);
  });
});
