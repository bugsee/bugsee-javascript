// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { collectSecureAreas, createObscuringSource, type SecureDocument } from './obscuring-source';
import type { SecureArea } from './protocol';
import { getShadowTracker } from './shadow-roots';

// Secure fields inside shadow trees, and the freshness of the rects, against a REAL DOM (jsdom).

const tracker = getShadowTracker(); // installs the wrapper on the real Element.prototype
const nativeAttach = (() => {
  // jsdom's own attachShadow, reached through the descriptor chain the wrapper sits on: used to build a root the tracker never saw.
  const frame = document.createElement('iframe');
  document.body.appendChild(frame);
  const fn = (frame.contentWindow as unknown as { Element: { prototype: Element } }).Element
    .prototype.attachShadow;
  frame.remove();
  return fn;
})();

const host = (): HTMLElement => document.body.appendChild(document.createElement('div'));
const html = (root: ShadowRoot | HTMLElement, markup: string): void => {
  root.innerHTML = markup;
};

beforeEach(() => {
  document.body.innerHTML = '';
});
afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = '';
});

describe('collectSecureAreas through shadow roots', () => {
  it.each([
    'open',
    'closed',
  ] as const)('finds a secure input and a .bugsee-hide in a %s root', (mode) => {
    const root = host().attachShadow({ mode });
    html(root, '<input type="password"><div class="bugsee-hide">x</div><input type="text">');
    const areas = collectSecureAreas(document);
    expect(areas.map((a) => a.type).sort()).toEqual(['hidden', 'text']);
    expect(areas).toHaveLength(2);
  });

  it('finds fields in a root nested inside a root, closed inside open', () => {
    const outer = host().attachShadow({ mode: 'open' });
    const inner = outer.appendChild(document.createElement('div')).attachShadow({ mode: 'closed' });
    html(inner, '<input autocomplete="cc-number">');
    expect(collectSecureAreas(document).map((a) => a.type)).toEqual(['text']);
  });

  it('honours .bugsee-show inside a shadow root and does not mask a plain input', () => {
    const root = host().attachShadow({ mode: 'closed' });
    html(root, '<input type="password" class="bugsee-show"><input type="email">');
    expect(collectSecureAreas(document)).toEqual([]);
  });

  it('keeps the document areas and the shadow areas both, document first', () => {
    html(document.body, '<input type="password" id="light">');
    const root = host().attachShadow({ mode: 'closed' });
    html(root, '<div class="bugsee-hide"></div>');
    expect(collectSecureAreas(document).map((a) => a.type)).toEqual(['text', 'hidden']);
  });

  it('skips a root whose host left the document and finds it again on reattach', () => {
    const h = host();
    html(h.attachShadow({ mode: 'closed' }), '<input type="password">');
    expect(collectSecureAreas(document)).toHaveLength(1);
    h.remove();
    expect(collectSecureAreas(document)).toEqual([]);
    document.body.appendChild(h);
    expect(collectSecureAreas(document)).toHaveLength(1);
  });

  it('fails CLOSED when a root cannot be read (a hostile querySelectorAll)', () => {
    const onError = vi.fn();
    const areas = collectSecureAreas(
      document,
      { onError },
      {
        roots: () => [
          {
            querySelectorAll: () => {
              throw new Error('hostile');
            },
          },
        ],
      },
    );
    expect(areas).toHaveLength(1);
    // the read failed, so focus is unknown: the keyboard signal is kept
    expect(areas[0]).toMatchObject({ type: 'text', focused: true, top: 0, left: 0 });
    expect(onError).toHaveBeenCalledTimes(1);
  });
});

describe('the .bugsee-hide type', () => {
  it.each([
    ['input', '<input class="bugsee-hide" type="checkbox">', 'text'],
    ['textarea', '<textarea class="bugsee-hide"></textarea>', 'text'],
    ['select', '<select class="bugsee-hide"></select>', 'text'],
    ['div', '<div class="bugsee-hide"></div>', 'hidden'],
    ['span', '<span class="bugsee-hide"></span>', 'hidden'],
    ['an element with no tag name', '<custom-el class="bugsee-hide"></custom-el>', 'hidden'],
  ])('a .bugsee-hide %s is typed %s (what the legacy script sent)', (_n, markup, type) => {
    html(document.body, markup);
    expect(collectSecureAreas(document).map((a) => a.type)).toEqual([type]);
  });

  it('an element without a localName is hidden, not text', () => {
    const el = { getBoundingClientRect: () => ({ top: 1, left: 2, bottom: 3, right: 4 }) };
    const fake = {
      querySelectorAll: (s: string) => (s === '.bugsee-hide' ? [el] : []),
    } as unknown as SecureDocument;
    expect(collectSecureAreas(fake, {}, { roots: () => [] })[0]?.type).toBe('hidden');
  });
});

describe('the secure-field focus flag', () => {
  it('is set on the focused secure input and on no other, light DOM', () => {
    html(document.body, '<input id="a" type="password"><input id="b" type="password">');
    (document.getElementById('b') as HTMLInputElement).focus();
    const areas = collectSecureAreas(document);
    expect(areas).toHaveLength(2);
    expect(areas.filter((a) => a.focused === true)).toHaveLength(1);
    expect(areas[1]?.focused).toBe(true);
    expect('focused' in (areas[0] as object)).toBe(false); // absent, not false
  });

  it.each([
    'open',
    'closed',
  ] as const)('is set for a field focused inside a %s shadow root', (mode) => {
    const root = host().attachShadow({ mode });
    html(root, '<input type="password" id="in">');
    (root.getElementById('in') as HTMLInputElement).focus();
    expect(root.activeElement).not.toBeNull();
    expect(collectSecureAreas(document).map((a) => a.focused)).toEqual([true]);
  });

  it('is absent when nothing is focused, and clears on blur', () => {
    html(document.body, '<input id="a" type="password">');
    const el = document.getElementById('a') as HTMLInputElement;
    expect(collectSecureAreas(document)[0]).not.toHaveProperty('focused');
    el.focus();
    expect(collectSecureAreas(document)[0]?.focused).toBe(true);
    el.blur();
    expect(collectSecureAreas(document)[0]).not.toHaveProperty('focused');
  });

  it('is never set on a `hidden` area, even when that element has focus', () => {
    html(document.body, '<div class="bugsee-hide" tabindex="0" id="d"></div>');
    (document.getElementById('d') as HTMLElement).focus();
    expect(document.activeElement?.id).toBe('d');
    expect(collectSecureAreas(document)[0]).toEqual({
      type: 'hidden',
      top: 0,
      left: 0,
      bottom: 0,
      right: 0,
    });
  });

  it('is set on a focused .bugsee-hide textarea', () => {
    html(document.body, '<textarea class="bugsee-hide" id="t"></textarea>');
    (document.getElementById('t') as HTMLTextAreaElement).focus();
    expect(collectSecureAreas(document)[0]).toMatchObject({ type: 'text', focused: true });
  });
});

describe('focus moving inside ONE shadow tree', () => {
  it.each([
    'open',
    'closed',
  ] as const)('re-posts when focus moves between two fields of a %s root', (mode) => {
    const root = host().attachShadow({ mode });
    html(root, '<input id="a" type="text" class="bugsee-hide"><input id="b" type="password">');
    const rect = (top: number) => () => ({ top, left: 0, bottom: top + 5, right: 5 }) as DOMRect;
    (root.getElementById('a') as HTMLElement).getBoundingClientRect = rect(10);
    (root.getElementById('b') as HTMLElement).getBoundingClientRect = rect(20);
    const onChange = vi.fn<(a: SecureArea[]) => void>();
    const src = createObscuringSource({ document, window, onChange, shadow: tracker });
    src.start();
    (root.getElementById('a') as HTMLInputElement).focus();
    onChange.mockClear();
    (root.getElementById('b') as HTMLInputElement).focus(); // the document sees no focus event for this move
    expect(onChange).toHaveBeenCalled();
    const areas = onChange.mock.calls.at(-1)?.[0] ?? [];
    expect(areas.filter((a) => a.focused === true)).toHaveLength(1);
    expect(areas.find((a) => a.focused === true)?.top).toBe(20); // WHICH field: `b`, the password input
    onChange.mockClear();
    (root.getElementById('b') as HTMLInputElement).blur();
    expect(onChange).toHaveBeenCalled();
    src.stop();
    onChange.mockClear();
    (root.getElementById('a') as HTMLInputElement).focus();
    expect(onChange).not.toHaveBeenCalled(); // listeners swept on stop
  });

  it('a focus / blur delivered only to the root (a browser does this for a move inside one tree) re-posts, and stop() removes it', () => {
    const root = host().attachShadow({ mode: 'closed' });
    html(root, '<input type="password">');
    const onChange = vi.fn<(a: SecureArea[]) => void>();
    const src = createObscuringSource({ document, window, onChange, shadow: tracker });
    src.start();
    onChange.mockClear();
    root.dispatchEvent(new Event('focus')); // non-bubbling: the document never sees it
    root.dispatchEvent(new Event('blur'));
    expect(onChange).toHaveBeenCalledTimes(2);
    const removed: string[] = [];
    const realRemove = root.removeEventListener.bind(root);
    root.removeEventListener = ((type: string, l: never, o: never) => {
      removed.push(type);
      realRemove(type, l, o);
    }) as never;
    src.stop();
    expect(removed).toEqual(expect.arrayContaining(['focus', 'blur', 'transitionrun']));
    onChange.mockClear();
    root.dispatchEvent(new Event('focus'));
    expect(onChange).not.toHaveBeenCalled();
  });

  it('ONE focus change into nested roots is ONE recompute, not one per ancestor root plus the document', () => {
    const outer = host().attachShadow({ mode: 'open' });
    const inner = outer.appendChild(document.createElement('div')).attachShadow({ mode: 'closed' });
    html(inner, '<input id="in" type="password">');
    // Settle jsdom's focus state: an earlier test's removed tree can leave a stale blur pending for the next focus().
    const pre = document.body.appendChild(document.createElement('input'));
    pre.focus();
    pre.blur();
    pre.remove();
    const onChange = vi.fn<(a: SecureArea[]) => void>();
    const src = createObscuringSource({ document, window, onChange, shadow: tracker });
    src.start();
    onChange.mockClear();
    (inner.getElementById('in') as HTMLInputElement).focus();
    expect(onChange).toHaveBeenCalledTimes(1);
    onChange.mockClear();
    (inner.getElementById('in') as HTMLInputElement).blur();
    expect(onChange).toHaveBeenCalledTimes(1);
    onChange.mockClear();
    (inner.getElementById('in') as HTMLInputElement).focus(); // a NEW event is not deduped against the old one
    expect(onChange).toHaveBeenCalledTimes(1);
    src.stop();
  });

  it('stop() forgets the last focus event, so a restarted source does not dedupe against it', () => {
    const root = host().attachShadow({ mode: 'closed' });
    html(root, '<input type="password">');
    const onChange = vi.fn<(a: SecureArea[]) => void>();
    const src = createObscuringSource({ document, window, onChange, shadow: tracker });
    const event = new Event('focus');
    src.start();
    onChange.mockClear();
    root.dispatchEvent(event);
    expect(onChange).toHaveBeenCalledTimes(1);
    root.dispatchEvent(event);
    expect(onChange).toHaveBeenCalledTimes(1); // the same event object: deduped
    src.stop();
    src.start();
    onChange.mockClear();
    root.dispatchEvent(event);
    expect(onChange).toHaveBeenCalledTimes(1); // forgotten on stop
    src.stop();
  });

  it('a focus move on a root stop() could not sweep is gated', () => {
    const h = host();
    const root = h.attachShadow({ mode: 'closed' });
    html(root, '<input id="a" type="password">');
    const onChange = vi.fn<(a: SecureArea[]) => void>();
    const src = createObscuringSource({ document, window, onChange, shadow: tracker });
    src.start();
    h.remove();
    src.stop();
    onChange.mockClear();
    root.dispatchEvent(new Event('focus'));
    expect(onChange).not.toHaveBeenCalled();
  });
});

/** Run the source until `n` changes arrive (jsdom MutationObserver callbacks are microtasks). */
const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe('createObscuringSource: roots are observed', () => {
  it('reports a secure field added to a root created AFTER start (closed)', async () => {
    const onChange = vi.fn<(a: SecureArea[]) => void>();
    const src = createObscuringSource({ document, window, onChange, shadow: tracker });
    src.start();
    onChange.mockClear();
    const root = host().attachShadow({ mode: 'closed' }); // created after start, only the wrapper sees it
    await flush();
    onChange.mockClear();
    html(root, '<input type="password">');
    await flush();
    expect(onChange).toHaveBeenCalled();
    expect(onChange.mock.calls.at(-1)?.[0]?.map((a) => a.type)).toEqual(['text']);
    src.stop();
  });

  it('reports a change inside an OPEN root that existed before start (found by the scan)', async () => {
    const root = nativeAttach.call(host(), { mode: 'open' });
    const onChange = vi.fn<(a: SecureArea[]) => void>();
    const src = createObscuringSource({ document, window, onChange, shadow: tracker });
    src.start();
    await flush();
    onChange.mockClear();
    html(root, '<div class="bugsee-hide"></div>');
    await flush();
    expect(onChange.mock.calls.at(-1)?.[0]?.map((a) => a.type)).toEqual(['hidden']);
    src.stop();
  });

  it('finds an open root that arrives inside a subtree added to the page (no attachShadow call)', async () => {
    const onChange = vi.fn<(a: SecureArea[]) => void>();
    const src = createObscuringSource({ document, window, onChange, shadow: tracker });
    src.start();
    await flush();
    const wrapper = document.createElement('section');
    const inner = wrapper.appendChild(document.createElement('div'));
    const root = nativeAttach.call(inner, { mode: 'open' });
    html(root, '<input type="password">');
    document.body.appendChild(wrapper);
    await flush();
    expect(onChange.mock.calls.at(-1)?.[0]?.map((a) => a.type)).toEqual(['text']);
    onChange.mockClear();
    html(root, '<input type="password"><input type="tel">'); // and the new root is observed from now on
    await flush();
    expect(onChange.mock.calls.at(-1)?.[0]).toHaveLength(2);
    src.stop();
  });

  it('observes roots the wrapper recorded BEFORE start', async () => {
    const root = host().attachShadow({ mode: 'closed' });
    const onChange = vi.fn<(a: SecureArea[]) => void>();
    const src = createObscuringSource({ document, window, onChange, shadow: tracker });
    src.start();
    await flush();
    onChange.mockClear();
    html(root, '<input type="password">');
    await flush();
    expect(onChange).toHaveBeenCalled();
    src.stop();
  });

  it('stops observing every root on stop()', async () => {
    const root = host().attachShadow({ mode: 'closed' });
    const onChange = vi.fn<(a: SecureArea[]) => void>();
    const src = createObscuringSource({ document, window, onChange, shadow: tracker });
    src.start();
    await flush();
    src.stop();
    onChange.mockClear();
    html(root, '<input type="password">');
    host().attachShadow({ mode: 'closed' });
    await flush();
    expect(onChange).not.toHaveBeenCalled();
  });
});

// A document wrapper that adds what jsdom lacks (fonts) and lets a test drive the observers.
function seam(over: Partial<SecureDocument> = {}): SecureDocument {
  return {
    querySelectorAll: (s: string) => document.querySelectorAll(s) as never,
    addEventListener: (t, l, o) => document.addEventListener(t, l, o as AddEventListenerOptions),
    removeEventListener: (t, l, o) =>
      document.removeEventListener(t, l, o as AddEventListenerOptions),
    body: document.body,
    documentElement: document.documentElement,
    get activeElement() {
      return document.activeElement;
    },
    ...over,
  };
}

/** The seam is a plain object, which a real MutationObserver refuses (it needs a Node): observe the real document for it (a root is a Node and passes through). */
class SeamMutationObserver extends MutationObserver {
  override observe(target: Node, options?: MutationObserverInit): void {
    super.observe(target instanceof Node ? target : document, options);
  }
}

class FakeResize {
  static instances: FakeResize[] = [];
  observed: unknown[] = [];
  disconnected = false;
  constructor(public cb: () => void) {
    FakeResize.instances.push(this);
  }
  observe(el: unknown): void {
    this.observed.push(el);
  }
  disconnect(): void {
    this.disconnected = true;
  }
}

describe('createObscuringSource: layout-only freshness', () => {
  let onChange: ReturnType<typeof vi.fn<(a: SecureArea[]) => void>>;
  let rectTop: number;
  beforeEach(() => {
    vi.useFakeTimers();
    FakeResize.instances = [];
    onChange = vi.fn();
    rectTop = 10;
    html(document.body, '<input type="password" id="p">');
    (document.getElementById('p') as HTMLElement).getBoundingClientRect = () =>
      ({ top: rectTop, left: 0, bottom: rectTop + 5, right: 5 }) as DOMRect;
  });

  const make = (over: Partial<Parameters<typeof createObscuringSource>[0]> = {}) =>
    createObscuringSource({
      document: seam(),
      window,
      onChange,
      shadow: tracker,
      resizeObserver: FakeResize as never,
      mutationObserver: SeamMutationObserver as never,
      ...over,
    });

  it('observes <html> and <body> with the ResizeObserver, and disconnects it on stop', () => {
    const src = make();
    src.start();
    const ro = FakeResize.instances[0];
    expect(ro?.observed).toEqual([document.documentElement, document.body]);
    src.stop();
    expect(ro?.disconnected).toBe(true);
  });

  it('skips an element the document does not have', () => {
    const src = make({
      document: seam({ documentElement: undefined, body: undefined }),
      mutationObserver: class {
        observe(): void {}
        disconnect(): void {}
      } as never,
    });
    src.start();
    expect(FakeResize.instances[0]?.observed).toEqual([]);
    src.stop();
  });

  it('a resize that moved a rect posts the new rects once the sample interval passes', () => {
    const src = make();
    src.start();
    onChange.mockClear();
    rectTop = 99;
    FakeResize.instances[0]?.cb();
    expect(onChange).not.toHaveBeenCalled(); // coalesced, not synchronous
    vi.advanceTimersByTime(100);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]?.[0]?.[0]?.top).toBe(99);
    src.stop();
  });

  it('a resize that moved nothing posts nothing (change-gated)', () => {
    const src = make();
    src.start();
    FakeResize.instances[0]?.cb();
    vi.advanceTimersByTime(100); // first sample: baseline differs from "never posted" -> posts once
    onChange.mockClear();
    FakeResize.instances[0]?.cb();
    FakeResize.instances[0]?.cb();
    vi.advanceTimersByTime(500);
    expect(onChange).not.toHaveBeenCalled();
    src.stop();
  });

  it('a burst of resizes is ONE recompute (bounded cost)', () => {
    const src = make();
    src.start();
    onChange.mockClear();
    rectTop = 50;
    for (let i = 0; i < 50; i++) {
      FakeResize.instances[0]?.cb();
    }
    vi.advanceTimersByTime(1000);
    expect(onChange).toHaveBeenCalledTimes(1);
    src.stop();
  });

  it('with no ResizeObserver a slow poll catches a layout-only move, and stop() ends it', () => {
    const src = createObscuringSource({
      mutationObserver: SeamMutationObserver as never,
      document: seam(),
      window,
      onChange,
      shadow: tracker,
    });
    const Original = (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver = undefined;
    try {
      src.start();
      onChange.mockClear();
      vi.advanceTimersByTime(3000);
      expect(onChange).toHaveBeenCalledTimes(1); // first poll: baseline; later polls: unchanged, silent
      rectTop = 77;
      vi.advanceTimersByTime(1000);
      expect(onChange).toHaveBeenCalledTimes(2);
      expect(onChange.mock.calls[1]?.[0]?.[0]?.top).toBe(77);
      src.stop();
      onChange.mockClear();
      rectTop = 1;
      vi.advanceTimersByTime(5000);
      expect(onChange).not.toHaveBeenCalled();
    } finally {
      (globalThis as { ResizeObserver?: unknown }).ResizeObserver = Original;
    }
  });

  it('the slow triggers re-scan for an open root that arrived with no mutation (resize, poll, fonts)', () => {
    const host1 = host();
    const src = make();
    src.start();
    const root = nativeAttach.call(host1, { mode: 'open' }); // no attachShadow wrapper call, no childList mutation
    html(root, '<input type="password">');
    expect(collectSecureAreas(document)).toHaveLength(1); // only the light-DOM field: the tracker has not seen the root
    onChange.mockClear();
    FakeResize.instances[0]?.cb();
    vi.advanceTimersByTime(100);
    expect(onChange.mock.calls.at(-1)?.[0]).toHaveLength(2);
    src.stop();
  });

  it('the poll re-scans too, and a late font swap does', () => {
    const f = { listeners: new Map<string, () => void>() };
    const fonts = {
      addEventListener: (t: string, l: () => void) => f.listeners.set(t, l),
      removeEventListener: () => undefined,
    };
    const src = createObscuringSource({
      mutationObserver: SeamMutationObserver as never,
      document: seam({ fonts }),
      window,
      onChange,
      shadow: tracker,
    });
    const Original = (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver = undefined;
    try {
      src.start();
      const root = nativeAttach.call(host(), { mode: 'open' });
      html(root, '<input type="password">');
      onChange.mockClear();
      vi.advanceTimersByTime(1000); // poll
      expect(onChange.mock.calls.at(-1)?.[0]).toHaveLength(2);
      const root2 = nativeAttach.call(host(), { mode: 'open' });
      html(root2, '<div class="bugsee-hide"></div>');
      f.listeners.get('loadingdone')?.();
      vi.advanceTimersByTime(100);
      expect(onChange.mock.calls.at(-1)?.[0]).toHaveLength(3);
      src.stop();
    } finally {
      (globalThis as { ResizeObserver?: unknown }).ResizeObserver = Original;
    }
  });

  it('a burst of resizes triggers ONE page scan, in the coalesced tick, not one per callback', () => {
    const discover = vi.fn(tracker.discover);
    const doc = seam();
    const src = make({ document: doc, shadow: { ...tracker, discover } as never });
    src.start();
    discover.mockClear();
    const pageScans = () => discover.mock.calls.filter((c) => c[0] === doc).length;
    for (let i = 0; i < 40; i++) {
      FakeResize.instances[0]?.cb();
    }
    expect(pageScans()).toBe(0); // nothing synchronous in the observer callback
    vi.advanceTimersByTime(1000);
    expect(pageScans()).toBe(1);
    document.body.dispatchEvent(new Event('transitionrun', { bubbles: true })); // motion sampling never scans
    vi.advanceTimersByTime(1000);
    expect(pageScans()).toBe(1);
    src.stop();
  });

  it('invalidate() drops the baseline: the next freshness check posts even an unchanged set', () => {
    const src = make();
    src.start();
    FakeResize.instances[0]?.cb();
    vi.advanceTimersByTime(100);
    onChange.mockClear();
    FakeResize.instances[0]?.cb();
    vi.advanceTimersByTime(100);
    expect(onChange).not.toHaveBeenCalled(); // unchanged
    src.invalidate();
    FakeResize.instances[0]?.cb();
    vi.advanceTimersByTime(100);
    expect(onChange).toHaveBeenCalledTimes(1);
    src.stop();
  });

  it('a scroll INSIDE a shadow tree (not composed, never reaches the window) recomputes, and stop() removes it', () => {
    const root = host().attachShadow({ mode: 'closed' });
    const src = make();
    src.start();
    onChange.mockClear();
    root.dispatchEvent(new Event('scroll'));
    expect(onChange).toHaveBeenCalledTimes(1);
    src.stop();
    onChange.mockClear();
    root.dispatchEvent(new Event('scroll'));
    expect(onChange).not.toHaveBeenCalled();
  });

  it('stop() also removes the listeners of a root whose host is out of the page (a real disconnected root)', () => {
    const h = host();
    const root = h.attachShadow({ mode: 'closed' });
    const src = make();
    src.start();
    h.remove(); // disconnected: roots() omits it, all() keeps it
    const removed: string[] = [];
    const realRemove = root.removeEventListener.bind(root);
    root.removeEventListener = ((type: string, l: never, o: never) => {
      removed.push(type);
      realRemove(type, l, o);
    }) as never;
    src.stop();
    expect(removed).toEqual(expect.arrayContaining(['scroll', 'focus', 'blur']));
  });

  it('observes a root whose host is NOT in the page yet, so a change after the host arrives is seen', async () => {
    vi.useRealTimers();
    const h = document.createElement('div'); // detached when the source starts
    const root = h.attachShadow({ mode: 'closed' });
    const src = createObscuringSource({
      mutationObserver: SeamMutationObserver as never,
      document: seam(),
      window,
      onChange,
      shadow: tracker,
    });
    src.start();
    document.body.appendChild(h);
    await flush();
    onChange.mockClear();
    html(root, '<input type="password">');
    await flush();
    expect(onChange).toHaveBeenCalled();
    src.stop();
  });

  it('the slow triggers also find an open root that appeared INSIDE a root already tracked', () => {
    const root = host().attachShadow({ mode: 'closed' });
    const src = make();
    src.start();
    const inner = root.appendChild(document.createElement('div'));
    const nested = nativeAttach.call(inner, { mode: 'open' }); // no wrapper call
    html(nested, '<input type="password">');
    onChange.mockClear();
    FakeResize.instances[0]?.cb();
    vi.advanceTimersByTime(100); // synchronous: before any MutationObserver callback could have found it
    expect(onChange.mock.calls.at(-1)?.[0]?.filter((a) => a.type === 'text')).toHaveLength(2);
    src.stop();
  });

  it('one root that cannot be observed is reported and does not stop the others or the triggers', () => {
    const onError = vi.fn();
    const good = {
      querySelectorAll: () => [],
      addEventListener: vi.fn(),
      removeEventListener: () => undefined,
    };
    const bad = { ...good, tag: 'bad' };
    const observed: unknown[] = [];
    const src = make({
      onError,
      shadow: {
        roots: () => [],
        all: () => [bad as never, good as never],
        subscribe: () => () => undefined,
        discover: () => undefined,
        ensure: () => undefined,
      },
      mutationObserver: class {
        observe(target: unknown): void {
          if ((target as { tag?: string }).tag === 'bad') {
            throw new Error('hostile');
          }
          observed.push(target);
        }
        disconnect(): void {}
      } as never,
    });
    src.start();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(observed).toContain(good);
    expect(FakeResize.instances).toHaveLength(1); // the later triggers still attached
    src.stop();
  });

  it('a sink that throws on a plain recompute (scroll) is reported, not thrown into the page', () => {
    const onError = vi.fn();
    const src = make({
      onChange: () => {
        throw new Error('sink down');
      },
      onError,
    });
    src.start();
    expect(() => window.dispatchEvent(new Event('scroll'))).not.toThrow();
    expect(onError).toHaveBeenCalled();
    src.stop();
  });

  it('a motion / scroll event on a listener stop() failed to remove is gated, and arms nothing that posts', () => {
    const listeners: Array<(e: unknown) => void> = []; // the transitionrun + scroll listeners only
    const stuck = {
      querySelectorAll: () => [],
      addEventListener: (t: string, l: (e: unknown) => void) => {
        if (t === 'transitionrun' || t === 'scroll') {
          listeners.push(l);
        }
      },
      removeEventListener: () => {
        throw new Error('cannot remove');
      },
    };
    const src = make({
      onError: vi.fn(),
      shadow: {
        roots: () => [],
        all: () => [stuck as never],
        subscribe: () => () => undefined,
        discover: () => undefined,
        ensure: () => undefined,
      },
      mutationObserver: class {
        observe(): void {}
        disconnect(): void {}
      } as never,
    });
    src.start();
    src.stop();
    onChange.mockClear();
    for (const l of listeners) {
      l({ type: 'transitionrun' }); // (also called for the scroll listener: both are gated by started)
    }
    vi.advanceTimersByTime(1000);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('a DOM mutation that moved nothing posts nothing (the mutation path is change-gated too)', async () => {
    vi.useRealTimers();
    const src = createObscuringSource({ document, window, onChange, shadow: tracker });
    src.start();
    await flush();
    onChange.mockClear();
    document.body.appendChild(document.createElement('span')); // a mutation: rects unchanged
    await flush();
    onChange.mockClear();
    document.body.appendChild(document.createElement('span'));
    await flush();
    expect(onChange).not.toHaveBeenCalled();
    src.stop();
  });

  it('uses no poll when a ResizeObserver exists', () => {
    const src = make();
    src.start();
    onChange.mockClear();
    rectTop = 5;
    vi.advanceTimersByTime(10_000);
    expect(onChange).not.toHaveBeenCalled();
    src.stop();
  });

  it('uses the ambient ResizeObserver when none is injected', () => {
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver = FakeResize;
    try {
      const src = createObscuringSource({
        mutationObserver: SeamMutationObserver as never,
        document: seam(),
        window,
        onChange,
        shadow: tracker,
      });
      src.start();
      expect(FakeResize.instances).toHaveLength(1);
      src.stop();
    } finally {
      delete (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
    }
  });

  describe('fonts', () => {
    const fontsOf = () => {
      let done: () => void = () => undefined;
      const listeners = new Map<string, () => void>();
      const removed: string[] = [];
      return {
        fonts: {
          ready: new Promise<void>((r) => {
            done = r;
          }),
          addEventListener: (t: string, l: () => void) => listeners.set(t, l),
          removeEventListener: (t: string) => removed.push(t),
        },
        done,
        listeners,
        removed,
      };
    };

    it('document.fonts.ready triggers a recompute', async () => {
      const f = fontsOf();
      const src = make({ document: seam({ fonts: f.fonts }) });
      src.start();
      onChange.mockClear();
      rectTop = 31;
      f.done();
      await Promise.resolve();
      await Promise.resolve();
      vi.advanceTimersByTime(100);
      expect(onChange.mock.calls.at(-1)?.[0]?.[0]?.top).toBe(31);
      src.stop();
    });

    it('a later font swap (loadingdone) triggers one too, and stop() detaches it', () => {
      const f = fontsOf();
      const src = make({ document: seam({ fonts: f.fonts }) });
      src.start();
      onChange.mockClear();
      rectTop = 32;
      f.listeners.get('loadingdone')?.();
      vi.advanceTimersByTime(100);
      expect(onChange.mock.calls.at(-1)?.[0]?.[0]?.top).toBe(32);
      src.stop();
      expect(f.removed).toEqual(['loadingdone']);
    });

    it('a ready that settles AFTER stop() does nothing', async () => {
      const f = fontsOf();
      const src = make({ document: seam({ fonts: f.fonts }) });
      src.start();
      src.stop();
      onChange.mockClear();
      f.done();
      await Promise.resolve();
      await Promise.resolve();
      vi.advanceTimersByTime(1000);
      expect(onChange).not.toHaveBeenCalled();
    });

    it('a rejected ready is swallowed', async () => {
      const src = make({
        document: seam({ fonts: { ready: Promise.reject(new Error('x')) } }),
      });
      expect(() => src.start()).not.toThrow();
      await Promise.resolve();
      src.stop();
    });

    it('tolerates a FontFaceSet with no event surface', () => {
      const src = make({ document: seam({ fonts: {} }) });
      expect(() => {
        src.start();
        src.stop();
      }).not.toThrow();
    });
  });

  describe('CSS transitions and animations', () => {
    const fire = (type: string, target: EventTarget = document.body): void => {
      target.dispatchEvent(new Event(type, { bubbles: true }));
    };

    it('samples at the interval while a transition runs, and once more when it ends', () => {
      const src = make();
      src.start();
      onChange.mockClear();
      fire('transitionrun');
      rectTop = 20;
      vi.advanceTimersByTime(100);
      rectTop = 30;
      vi.advanceTimersByTime(100);
      rectTop = 40;
      vi.advanceTimersByTime(100);
      expect(onChange.mock.calls.map((c) => c[0]?.[0]?.top)).toEqual([20, 30, 40]);
      rectTop = 50;
      fire('transitionend'); // the settled position
      vi.advanceTimersByTime(100);
      expect(onChange.mock.calls.at(-1)?.[0]?.[0]?.top).toBe(50);
      const calls = onChange.mock.calls.length;
      rectTop = 60;
      vi.advanceTimersByTime(2000); // sampling stopped
      expect(onChange.mock.calls.length).toBe(calls);
      src.stop();
    });

    it.each([
      ['transitionrun', 'transitionend'],
      ['transitionrun', 'transitioncancel'],
      ['animationstart', 'animationend'],
      ['animationstart', 'animationcancel'],
    ])('%s … %s opens and closes the sampling window', (start, end) => {
      const src = make();
      src.start();
      fire(start);
      vi.advanceTimersByTime(100);
      onChange.mockClear();
      rectTop = 11;
      fire(end);
      vi.advanceTimersByTime(100);
      expect(onChange).toHaveBeenCalledTimes(1);
      rectTop = 12;
      vi.advanceTimersByTime(1000);
      expect(onChange).toHaveBeenCalledTimes(1);
      src.stop();
    });

    it('keeps sampling while ANOTHER transition is still running', () => {
      const src = make();
      src.start();
      fire('transitionrun');
      fire('transitionrun');
      vi.advanceTimersByTime(100);
      onChange.mockClear();
      fire('transitionend'); // one of two
      rectTop = 71;
      vi.advanceTimersByTime(100);
      rectTop = 72;
      vi.advanceTimersByTime(100);
      expect(onChange.mock.calls.map((c) => c[0]?.[0]?.top)).toEqual([71, 72]);
      src.stop();
    });

    it('a lost end event cannot keep sampling forever (capped at 5 s past the last start)', () => {
      const src = make();
      src.start();
      fire('transitionrun');
      vi.advanceTimersByTime(5000);
      onChange.mockClear();
      rectTop += 1;
      vi.advanceTimersByTime(5000);
      expect(onChange).not.toHaveBeenCalled();
      src.stop();
    });

    it('a stray end event with nothing running does not go negative or sample forever', () => {
      const src = make();
      src.start();
      onChange.mockClear();
      fire('transitionend');
      fire('transitionend');
      rectTop = 90;
      vi.advanceTimersByTime(100);
      expect(onChange).toHaveBeenCalledTimes(1);
      fire('transitionrun'); // a later start still works after the strays
      rectTop = 91;
      vi.advanceTimersByTime(100);
      expect(onChange).toHaveBeenCalledTimes(2);
      src.stop();
    });

    it('ignores an unrelated event type', () => {
      const src = make();
      src.start();
      onChange.mockClear();
      rectTop = 3;
      fire('click');
      vi.advanceTimersByTime(1000);
      expect(onChange).not.toHaveBeenCalled();
      src.stop();
    });

    it('hears a transition inside a CLOSED shadow root (listeners are on the root, not only the document)', () => {
      const root = host().attachShadow({ mode: 'closed' });
      const src = make();
      src.start();
      onChange.mockClear();
      rectTop = 44;
      root.dispatchEvent(new Event('transitionrun')); // not bubbling: only a listener on the root sees it
      vi.advanceTimersByTime(100);
      expect(onChange).toHaveBeenCalled();
      src.stop();
    });

    it('a root created after start is watched too, and stop() removes the listeners', () => {
      const src = make();
      src.start();
      const root = host().attachShadow({ mode: 'closed' });
      onChange.mockClear();
      rectTop = 45;
      root.dispatchEvent(new Event('transitionrun'));
      vi.advanceTimersByTime(100);
      expect(onChange).toHaveBeenCalled();
      src.stop();
      onChange.mockClear();
      rectTop = 46;
      root.dispatchEvent(new Event('transitionrun'));
      vi.advanceTimersByTime(1000);
      expect(onChange).not.toHaveBeenCalled();
    });

    it('a motion event on a root stop() could not sweep (its host is detached) is gated', () => {
      const h = host();
      const root = h.attachShadow({ mode: 'closed' });
      const src = make();
      src.start();
      h.remove(); // roots() no longer returns it, so stop() leaves its listener behind
      src.stop();
      onChange.mockClear();
      rectTop = 8;
      root.dispatchEvent(new Event('transitionrun'));
      vi.advanceTimersByTime(1000);
      expect(onChange).not.toHaveBeenCalled();
    });
  });

  it('a root whose listener cannot be removed is reported by stop(), which still detaches the rest', () => {
    const onError = vi.fn();
    const bad = {
      querySelectorAll: () => [],
      addEventListener: () => undefined,
      removeEventListener: () => {
        throw new Error('hostile');
      },
    };
    const fakeShadow = {
      roots: () => [bad as never],
      all: () => [bad as never],
      subscribe: () => () => undefined,
      discover: () => undefined,
      ensure: () => undefined,
    };
    const src = make({
      shadow: fakeShadow,
      onError,
      mutationObserver: class {
        observe(): void {}
        disconnect(): void {}
      } as never,
    });
    src.start();
    const ro = FakeResize.instances[0];
    expect(() => src.stop()).not.toThrow();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(ro?.disconnected).toBe(true);
  });

  it('a layout gate that throws still posts (unknown is not unchanged), reports once per read, and never silences the path', () => {
    const onError = vi.fn();
    const src = make({
      onError,
      signature: () => {
        throw new Error('iframe rect');
      },
    });
    src.start();
    onChange.mockClear();
    rectTop = 200;
    FakeResize.instances[0]?.cb();
    vi.advanceTimersByTime(100);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]?.[0]?.[0]?.top).toBe(200);
    expect(onError).toHaveBeenCalledTimes(1);
    FakeResize.instances[0]?.cb();
    vi.advanceTimersByTime(100);
    expect(onChange).toHaveBeenCalledTimes(2); // can never prove "unchanged", so it keeps posting
    src.stop();
  });

  it('a recompute that throws on the freshness path is reported, not thrown', () => {
    const onError = vi.fn();
    const src = make({
      onChange: () => {
        throw new Error('sink down');
      },
      onError,
    });
    src.start();
    FakeResize.instances[0]?.cb();
    expect(() => vi.advanceTimersByTime(100)).not.toThrow();
    expect(onError).toHaveBeenCalled();
    src.stop();
  });

  it('a scroll after a freshness post re-baselines, so the next resize posts again', () => {
    const src = make();
    src.start();
    rectTop = 21;
    FakeResize.instances[0]?.cb();
    vi.advanceTimersByTime(100);
    onChange.mockClear();
    window.dispatchEvent(new Event('scroll'));
    expect(onChange).toHaveBeenCalledTimes(1); // the existing, unconditional path
    onChange.mockClear();
    FakeResize.instances[0]?.cb();
    vi.advanceTimersByTime(100);
    expect(onChange).toHaveBeenCalledTimes(1); // baseline was reset by the scroll recompute
    src.stop();
  });
});
