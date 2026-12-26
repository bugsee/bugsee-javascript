import { latchSensitiveInput } from '@bugsee/core';
import { describe, expect, it, vi } from 'vitest';
import {
  collectSecureAreas,
  createObscuringSource,
  SECURE_INPUT_SELECTOR,
} from './obscuring-source';
import type { SecureArea } from './protocol';

// A fake element with a rect.
const el = (top: number) => ({
  getBoundingClientRect: () => ({ top, left: top + 1, bottom: top + 2, right: top + 3 }),
});

// A fake DOM document: querySelectorAll by selector + an event-listener registry.
function fakeDoc(bySelector: Record<string, ReturnType<typeof el>[]>) {
  const listeners = new Map<string, Set<() => void>>();
  return {
    querySelectorAll: (sel: string) => bySelector[sel] ?? [],
    addEventListener: (type: string, l: () => void) => {
      (listeners.get(type) ?? listeners.set(type, new Set()).get(type))?.add(l);
    },
    removeEventListener: (type: string, l: () => void) => listeners.get(type)?.delete(l),
    body: {},
    fire: (type: string) => {
      for (const l of [...(listeners.get(type) ?? [])]) l();
    },
  };
}

// The auto-detect secure-input selector EXCLUDES `.bugsee-show` (the legacy opt-out keeps such a field visible).
const SECURE_INPUT = SECURE_INPUT_SELECTOR;
const HIDE = '.bugsee-hide';

describe('collectSecureAreas: an input inside a latched wrapper (#803 item 8)', () => {
  const LATCH = 'input:not(.bugsee-show)';
  const inside = (top: number, parent: unknown) => ({ ...el(top), parentNode: parent });

  it('is a secure area when only its wrapper (one the SDK could not read) is latched', () => {
    const wrapper = { parentNode: {} };
    latchSensitiveInput(wrapper);
    const doc = fakeDoc({ [LATCH]: [inside(30, wrapper) as never] });
    expect(collectSecureAreas(doc)).toEqual([
      { type: 'text', top: 30, left: 31, bottom: 32, right: 33 },
    ]);
  });

  it('is not one when nothing around it is latched', () => {
    const doc = fakeDoc({ [LATCH]: [inside(30, { parentNode: {} }) as never] });
    expect(collectSecureAreas(doc)).toEqual([]);
  });
});

describe('collectSecureAreas', () => {
  it('collects secure inputs (text) + .bugsee-hide elements (hidden) with viewport rects', () => {
    const doc = fakeDoc({ [SECURE_INPUT]: [el(10)], [HIDE]: [el(20)] });
    expect(collectSecureAreas(doc)).toEqual([
      { type: 'text', top: 10, left: 11, bottom: 12, right: 13 },
      { type: 'hidden', top: 20, left: 21, bottom: 22, right: 23 },
    ]);
  });

  it('dedupes an element matched by BOTH selectors (a secure input is reported once, as text)', () => {
    const shared = el(5);
    const doc = fakeDoc({ [SECURE_INPUT]: [shared], [HIDE]: [shared] });
    const areas = collectSecureAreas(doc);
    expect(areas).toHaveLength(1);
    expect(areas[0]?.type).toBe('text');
  });

  it('returns empty when nothing is secured', () => {
    expect(collectSecureAreas(fakeDoc({}))).toEqual([]);
  });
});

describe('createObscuringSource — listener registration', () => {
  /**
   * Both options are load-bearing, and neither was asserted — dropping either survived every test.
   *
   * `passive: true` is a promise to the browser that the handler will never call `preventDefault`. It is
   * the difference between observing scroll and being able to block it, and the SDK's binding rule is
   * that instrumentation must not alter application behavior. Losing it also costs the browser's
   * scroll-optimization fast path on the very events that fire most.
   *
   * `capture: true` runs the handler on the way DOWN, so a page that calls `stopPropagation` in its own
   * bubble-phase handler cannot hide scroll/resize/focus changes from the recomputation. If it could, the
   * secure rects would go stale exactly when the layout moved — masks left behind over the wrong pixels.
   */
  it('registers every listener capture-phase and passive, on both targets', () => {
    const registrations: Array<{ target: string; type: string; options: unknown }> = [];
    const record = (target: string) => ({
      addEventListener: (type: string, _l: unknown, options: unknown) =>
        registrations.push({ target, type, options }),
      removeEventListener: () => {},
    });
    const doc = { ...fakeDoc({}), ...record('document') };
    const win = { ...record('window') };

    const source = createObscuringSource({
      document: doc as never,
      window: win as never,
      onChange: () => {},
      mutationObserver: undefined,
    });
    source.start();

    expect(registrations.length).toBeGreaterThan(0);
    expect(registrations.some((r) => r.target === 'window')).toBe(true);
    expect(registrations.some((r) => r.target === 'document')).toBe(true);
    for (const r of registrations) {
      expect(r.options, `${r.target}/${r.type}`).toEqual({ capture: true, passive: true });
    }
    source.stop();
  });

  it('removes each listener with the same options object it registered', () => {
    // A listener removed with different options is NOT removed at all — the DOM matches on
    // (type, listener, capture). Getting this wrong leaks a live handler past `stop()`, which keeps
    // recomputing secure rects for a session that has ended.
    const added: Array<[string, unknown, unknown]> = [];
    const removed: Array<[string, unknown, unknown]> = [];
    const target = {
      addEventListener: (t: string, l: unknown, o: unknown) => added.push([t, l, o]),
      removeEventListener: (t: string, l: unknown, o: unknown) => removed.push([t, l, o]),
    };
    const source = createObscuringSource({
      document: { ...fakeDoc({}), ...target } as never,
      window: { ...target } as never,
      onChange: () => {},
      mutationObserver: undefined,
    });
    source.start();
    source.stop();

    expect(removed.length).toBe(added.length);
    for (const [type, listener, options] of added) {
      expect(removed).toContainEqual([type, listener, options]);
    }
  });
});

describe('createObscuringSource', () => {
  it('snapshot() returns the CURRENT secure areas', () => {
    const doc = fakeDoc({ [SECURE_INPUT]: [el(1)], [HIDE]: [] });
    const src = createObscuringSource({ document: doc, onChange: () => {} });
    expect(src.snapshot()).toEqual([{ type: 'text', top: 1, left: 2, bottom: 3, right: 4 }]);
  });

  it('tells onDomChange BEFORE it reports the new areas, on every mutation batch (the composer drops what it cached about frames)', () => {
    const doc = fakeDoc({ [HIDE]: [el(7)] });
    let mutate: () => void = () => {};
    class MO {
      constructor(cb: () => void) {
        mutate = cb;
      }
      observe = vi.fn();
      disconnect = vi.fn();
    }
    const order: string[] = [];
    const src = createObscuringSource({
      document: doc,
      onChange: () => order.push('onChange'),
      onDomChange: () => order.push('onDomChange'),
      mutationObserver: MO as never,
    });
    src.start();
    mutate();
    mutate();
    expect(order).toEqual(['onDomChange', 'onChange', 'onDomChange']); // the second batch moved nothing: told, not re-reported
  });

  it('tells onDomChange on every backstop poll where no ResizeObserver exists (nothing else would report a DOM change there)', () => {
    vi.useFakeTimers();
    try {
      const onDomChange = vi.fn();
      const src = createObscuringSource({
        document: fakeDoc({ [HIDE]: [el(7)] }),
        onChange: vi.fn(),
        onDomChange,
        mutationObserver: undefined,
      });
      src.start();
      expect(onDomChange).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1000);
      expect(onDomChange).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(1000);
      expect(onDomChange).toHaveBeenCalledTimes(2);
      src.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('recomputes + emits onChange on a DOM mutation (via the injected MutationObserver)', () => {
    const doc = fakeDoc({ [HIDE]: [el(7)] });
    let mutate: () => void = () => {};
    const observe = vi.fn();
    class MO {
      constructor(cb: () => void) {
        mutate = cb;
      }
      observe = observe;
      disconnect = vi.fn();
    }
    const onChange = vi.fn();
    const src = createObscuringSource({ document: doc, onChange, mutationObserver: MO as never });
    src.start();
    expect(observe).toHaveBeenCalledTimes(1); // observing on start
    expect(observe.mock.calls[0]?.[0]).toBe(doc.body); // observes the body when present
    expect(observe.mock.calls[0]?.[1]).toEqual({
      childList: true,
      subtree: true,
      attributes: true,
      attributeOldValue: true,
      characterData: true, // a text-node change can move a secure element
    });
    mutate(); // a DOM change
    expect(onChange).toHaveBeenCalledWith([
      { type: 'hidden', top: 7, left: 8, bottom: 9, right: 10 },
    ]);
  });

  it('latches a type flip from a mutation record, and survives a malformed record (#766)', () => {
    const flipped = el(5);
    const doc = fakeDoc({ 'input:not(.bugsee-show)': [flipped] });
    let mutate: (records: unknown[]) => void = () => {};
    class MO {
      constructor(cb: (r: unknown[]) => void) {
        mutate = cb;
      }
      observe = vi.fn();
      disconnect = vi.fn();
    }
    const onChange = vi.fn();
    const onError = vi.fn();
    const src = createObscuringSource({
      document: doc,
      onChange,
      onError,
      mutationObserver: MO as never,
    });
    src.start();
    // null target, a non-type attribute and a non-sensitive old value must not latch (and must not throw)
    mutate([
      { attributeName: 'type', oldValue: 'password', target: null },
      { attributeName: 'class', oldValue: 'password', target: flipped },
      { attributeName: 'type', oldValue: 'text', target: flipped },
    ]);
    expect(onError).not.toHaveBeenCalled();
    expect(src.snapshot()).toEqual([]);
    mutate([{ attributeName: 'type', oldValue: 'password', target: flipped }]);
    expect(src.snapshot()).toEqual([{ type: 'text', top: 5, left: 6, bottom: 7, right: 8 }]);
  });

  it('recomputes on window scroll/resize/orientation/load + document focus/blur, and stop() detaches', () => {
    const doc = fakeDoc({ [HIDE]: [el(0)] });
    const win = fakeDoc({});
    const onChange = vi.fn();
    const disconnectSpy = vi.fn();
    class MO {
      observe = vi.fn();
      disconnect = disconnectSpy;
    }
    const src = createObscuringSource({
      document: doc,
      window: win,
      onChange,
      mutationObserver: MO as never,
    });
    src.start();
    win.fire('scroll');
    win.fire('orientationchange');
    win.fire('load'); // a frame-tree load re-triggers compose (so a static sub-frame re-bubbles)
    doc.fire('focus');
    expect(onChange).toHaveBeenCalledTimes(4);
    src.stop();
    expect(disconnectSpy).toHaveBeenCalledTimes(1); // observer disconnected
    onChange.mockClear();
    win.fire('scroll'); // detached → no more callbacks
    win.fire('load');
    doc.fire('focus');
    expect(onChange).not.toHaveBeenCalled();
  });

  it('emits VIEWPORT rects (no scroll added — the composer applies offsets)', () => {
    const doc = fakeDoc({ [HIDE]: [el(7)] });
    let last: SecureArea[] | undefined;
    const src = createObscuringSource({
      document: doc,
      window: fakeDoc({}),
      onChange: (a) => {
        last = a;
      },
    });
    expect(src.snapshot()).toEqual([{ type: 'hidden', top: 7, left: 8, bottom: 9, right: 10 }]);
    src.start();
    doc.fire('focus');
    expect(last).toEqual([{ type: 'hidden', top: 7, left: 8, bottom: 9, right: 10 }]);
    src.stop();
  });

  it('start() is idempotent — a second start does not double-attach (no duplicate emits)', () => {
    const doc = fakeDoc({ [HIDE]: [el(0)] });
    const onChange = vi.fn();
    const observe = vi.fn();
    class MO {
      observe = observe;
      disconnect = vi.fn();
    }
    const src = createObscuringSource({ document: doc, onChange, mutationObserver: MO as never });
    src.start();
    src.start(); // second start must be a no-op
    expect(observe).toHaveBeenCalledTimes(1); // observer attached once, not twice
    doc.fire('focus');
    expect(onChange).toHaveBeenCalledTimes(1); // a single listener ⇒ one emit, not two
    src.stop();
  });

  it('observes document.body when present, else the document itself (no-body fallback)', () => {
    const observe = vi.fn();
    class MO {
      observe = observe;
      disconnect = vi.fn();
    }
    // A document with NO `body` (the optional field omitted) → the source falls back to observing it directly.
    const { body: _drop, ...docNoBody } = fakeDoc({});
    createObscuringSource({
      document: docNoBody,
      onChange: () => {},
      mutationObserver: MO as never,
    }).start();
    expect(observe).toHaveBeenCalledTimes(1);
    expect(observe.mock.calls[0]?.[0]).toBe(docNoBody); // observed the document itself
  });

  it('degrades when no MutationObserver is available (no throw; events still work)', () => {
    const doc = fakeDoc({ [HIDE]: [el(0)] });
    const onChange = vi.fn();
    const src = createObscuringSource({ document: doc, onChange, mutationObserver: undefined });
    expect(() => src.start()).not.toThrow();
    doc.fire('focus');
    expect(onChange).toHaveBeenCalledTimes(1); // focus listener still drives recompute
    src.stop();
  });
});
