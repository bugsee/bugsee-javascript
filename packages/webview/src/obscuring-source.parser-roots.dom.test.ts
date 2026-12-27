// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createObscuringSource } from './obscuring-source';
import { PARSE_MS } from './parser-roots';
import { createShadowTracker } from './shadow-roots';

// The real source over jsdom's elements, on a document that says it is loading (#920).
describe('createObscuringSource: a root the parser attaches', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const setup = () => {
    document.body.innerHTML = '<div id="h"></div>';
    const listeners = new Map<string, () => void>();
    const fake = {
      readyState: 'loading',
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
    const attachField = () => {
      const host = document.getElementById('h') as HTMLElement;
      host.attachShadow({ mode: 'open' }).innerHTML = '<input type="password">';
    };
    return {
      listeners,
      source,
      posts,
      changes,
      errors,
      attachField,
      batch: (records: unknown[] = []) => batch?.(records),
    };
  };

  it('masks its field within a tick, with no mutation, and says the DOM changed', () => {
    const s = setup();
    const before = s.posts.length;
    s.attachField();
    vi.advanceTimersByTime(PARSE_MS);
    expect(s.posts.length).toBeGreaterThan(before);
    expect(s.posts.at(-1)).toHaveLength(1);
    expect(s.changes.length).toBeGreaterThan(0);
    s.source.stop();
  });

  it('masks it in the batch that follows, and says the DOM changed again', () => {
    const s = setup();
    s.attachField();
    s.batch();
    expect(s.posts.at(-1)).toHaveLength(1);
    expect(s.changes).toHaveLength(2);
    s.source.stop();
  });

  it('sweeps the whole document once it is parsed, wherever the host is', () => {
    const s = setup();
    const early = document.createElement('div');
    document.body.prepend(early); // never on the path
    early.attachShadow({ mode: 'open' }).innerHTML = '<input type="password">';
    vi.advanceTimersByTime(PARSE_MS * 3);
    expect(s.posts.at(-1) ?? []).toHaveLength(0);
    const changed = s.changes.length;
    s.listeners.get('DOMContentLoaded')?.();
    expect(s.posts.at(-1)).toHaveLength(1);
    expect(s.changes).toHaveLength(changed + 1);
    s.source.stop();
  });

  it('leaves no timer or listener behind when stopped while loading', () => {
    const s = setup();
    s.source.stop();
    expect(s.listeners.has('DOMContentLoaded')).toBe(false);
    vi.advanceTimersByTime(PARSE_MS * 3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('remembers the host that was open at start, whatever is appended behind it', () => {
    const s = setup();
    document.body.append(document.createElement('aside'));
    s.attachField();
    vi.advanceTimersByTime(PARSE_MS);
    expect(s.posts.at(-1)).toHaveLength(1);
    s.source.stop();
  });

  it('remembers an added custom element that is not on the path', () => {
    const s = setup();
    const host = document.createElement('x-field');
    document.body.append(host, document.createElement('aside'));
    s.batch([{ addedNodes: [host] }]);
    host.attachShadow({ mode: 'open' }).innerHTML = '<input type="password">';
    vi.advanceTimersByTime(PARSE_MS);
    expect(s.posts.at(-1)).toHaveLength(1);
    s.source.stop();
  });

  it('still attaches its other triggers when the watch cannot start', () => {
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
});
