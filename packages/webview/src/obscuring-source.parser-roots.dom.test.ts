// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createObscuringSource } from './obscuring-source';
import { createShadowTracker } from './shadow-roots';

// Declarative shadow roots on a page that is still parsing (#920): the real source over jsdom's elements, on a document
// that says it is loading. jsdom has no declarative shadow DOM; a root attached with no tracker wrapping `attachShadow`
// is as unseen as a declared one.
describe('createObscuringSource: a root the parser attaches', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const setup = (state = 'loading') => {
    document.body.innerHTML = '<div id="h"></div><p></p>';
    const listeners = new Map<string, () => void>();
    const fake = {
      readyState: state,
      documentElement: document.documentElement,
      body: document.body,
      activeElement: null,
      querySelectorAll: (s: string) => document.querySelectorAll(s),
      addEventListener: (type: string, fn: () => void) => listeners.set(type, fn),
      removeEventListener: (type: string) => listeners.delete(type),
    };
    let batch: ((records: unknown[]) => void) | undefined;
    class Observer {
      constructor(fn: (records: unknown[]) => void) {
        batch = fn;
      }
      observe(): void {}
      disconnect(): void {}
    }
    // with one there is no backstop poll, which would find the root by itself
    class Resize {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
    const posts: unknown[][] = [];
    const changes: unknown[] = [];
    const errors: unknown[] = [];
    const source = createObscuringSource({
      document: fake as never,
      shadow: createShadowTracker({ proto: {} }),
      mutationObserver: Observer as never,
      resizeObserver: Resize as never,
      onChange: (areas) => posts.push(areas),
      onDomChange: (records) => changes.push(records),
      onError: (error) => errors.push(error),
    });
    source.start();
    const host = document.getElementById('h') as HTMLElement;
    const attachField = () => {
      host.attachShadow({ mode: 'open' }).innerHTML = '<input type="password">';
    };
    // as a browser does: the state has left `loading` when the event is heard
    const parsed = () => {
      fake.readyState = 'interactive';
      listeners.get('DOMContentLoaded')?.();
    };
    return {
      fake,
      listeners,
      source,
      posts,
      changes,
      errors,
      host,
      attachField,
      parsed,
      batch: (records: unknown[]) => batch?.(records),
    };
  };
  const fields = (s: { posts: unknown[][] }) => (s.posts.at(-1) ?? []).length;

  it('masks its field within 100 ms, with no mutation, and says the DOM changed', () => {
    const s = setup();
    s.attachField();
    vi.advanceTimersByTime(99);
    expect(fields(s)).toBe(0);
    vi.advanceTimersByTime(1);
    expect(fields(s)).toBe(1);
    expect(s.changes).toHaveLength(1);
    s.source.stop();
  });

  it('finds a root inside a root it already has', () => {
    const s = setup();
    const inner = s.host.attachShadow({ mode: 'open' });
    inner.innerHTML = '<div></div>';
    vi.advanceTimersByTime(100);
    (inner.firstElementChild as HTMLElement).attachShadow({ mode: 'open' }).innerHTML =
      '<input type="password">';
    vi.advanceTimersByTime(100);
    expect(fields(s)).toBe(1);
    s.source.stop();
  });

  // the composer scans every frame when told the DOM changed: not ten times a second for nothing
  it('says nothing when a look finds no new root', () => {
    const s = setup();
    vi.advanceTimersByTime(1000);
    expect(s.changes).toEqual([]);
    s.source.stop();
  });

  it('says the DOM changed once for a mutation batch that brings a new root', () => {
    const s = setup();
    s.attachField();
    s.batch([{ addedNodes: [s.host] }]);
    expect(fields(s)).toBe(1);
    expect(s.changes).toHaveLength(1); // the root is found first, and one call covers both
    s.batch([{ addedNodes: [s.host] }]);
    expect(s.changes).toHaveLength(2);
    s.source.stop();
  });

  it('looks once more when the document is parsed, and stops', () => {
    const s = setup();
    s.attachField();
    s.parsed();
    expect(fields(s)).toBe(1);
    expect(s.listeners.has('DOMContentLoaded')).toBe(false);
    expect(vi.getTimerCount()).toBeLessThanOrEqual(1); // the sampler the found root asked for
    vi.advanceTimersByTime(1000);
    expect(vi.getTimerCount()).toBe(0);
    s.source.stop();
  });

  it('goes on looking after a DOMContentLoaded the page made up', () => {
    const s = setup();
    s.listeners.get('DOMContentLoaded')?.();
    s.attachField();
    vi.advanceTimersByTime(100);
    expect(fields(s)).toBe(1);
    s.source.stop();
  });

  it('does the same when the page kept the event to itself', () => {
    const s = setup();
    s.attachField();
    s.fake.readyState = 'interactive';
    vi.advanceTimersByTime(100);
    expect(fields(s)).toBe(1);
    expect(s.listeners.has('DOMContentLoaded')).toBe(false);
    vi.advanceTimersByTime(1000);
    expect(vi.getTimerCount()).toBe(0);
    s.source.stop();
  });

  it('does not look on a timer at a document that is already parsed', () => {
    const s = setup('complete');
    expect(s.listeners.has('DOMContentLoaded')).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    s.source.stop();
  });

  it('leaves no timer or listener behind when stopped while loading', () => {
    const s = setup();
    const parsed = s.listeners.get('DOMContentLoaded') as () => void;
    s.source.stop();
    expect(s.listeners.has('DOMContentLoaded')).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    s.attachField();
    parsed(); // one already on its way
    expect(fields(s)).toBe(0);
  });

  it('keeps a page whose clearInterval throws out of it, and looks no more', () => {
    const real = globalThis.clearInterval;
    const failure = new Error('no');
    try {
      const s = setup();
      globalThis.clearInterval = () => {
        throw failure;
      };
      expect(s.parsed).not.toThrow();
      expect(s.errors).toEqual([failure]);
      expect(s.listeners.has('DOMContentLoaded')).toBe(false);
      s.attachField();
      vi.advanceTimersByTime(1000);
      expect(fields(s)).toBe(0);
      globalThis.clearInterval = real;
      s.source.stop();
    } finally {
      globalThis.clearInterval = real;
    }
  });

  it('still attaches its other triggers when the timer cannot be set', () => {
    const real = globalThis.setInterval;
    const failure = new Error('no');
    globalThis.setInterval = (() => {
      globalThis.setInterval = real;
      throw failure;
    }) as never;
    try {
      const s = setup();
      expect(s.errors).toContain(failure);
      expect(s.listeners.has('focus')).toBe(true);
      s.source.stop();
    } finally {
      globalThis.setInterval = real;
    }
  });

  it('reports a look that throws, as any push path', () => {
    const s = setup();
    const failure = new Error('gate');
    Object.defineProperty(s.fake, 'readyState', {
      get: () => {
        throw failure;
      },
    });
    vi.advanceTimersByTime(100);
    expect(s.errors).toContain(failure);
    s.source.stop();
  });
});
