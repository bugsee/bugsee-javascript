// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cpuNowMs } from './cpu-clock.test-helper';
import {
  clearShadowErrorSink,
  createShadowTracker,
  getShadowTracker,
  type QueryRoot,
  setShadowErrorSink,
} from './shadow-roots';

// A fresh prototype per test: the tracker wraps whatever `attachShadow` is on the object it is given, so
// each case owns its prototype and the real `Element.prototype` is only touched by the singleton test.
const nativeAttach = Element.prototype.attachShadow;
let proto: { attachShadow: unknown };
let seq = 0;
beforeEach(() => {
  seq++;
  proto = {
    attachShadow: function attachShadow(this: Element, init: ShadowRootInit) {
      return nativeAttach.call(this, init);
    },
  };
});
afterEach(() => {
  document.body.innerHTML = '';
});

/** Call the (possibly wrapped) `attachShadow` on a real host element. */
const attach = (mode: 'open' | 'closed', host?: HTMLElement): ShadowRoot => {
  const el = host ?? document.body.appendChild(document.createElement('div'));
  return (proto.attachShadow as (init: ShadowRootInit) => ShadowRoot).call(el, { mode });
};

describe('attachShadow wrapper', () => {
  it('records a CLOSED root that no property on the host reveals', () => {
    const t = createShadowTracker({ proto });
    t.ensure();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = attach('closed', host);
    expect(host.shadowRoot).toBeNull(); // closed: unreachable without the call
    expect(t.roots()).toEqual([root]);
  });

  it('records an open root the same way', () => {
    const t = createShadowTracker({ proto });
    t.ensure();
    const host = document.createElement('div');
    document.body.appendChild(host);
    expect(t.roots()).toEqual([]);
    const root = attach('open', host);
    expect(t.roots()).toEqual([root]);
  });

  it('returns exactly what the original returns', () => {
    const results: unknown[] = [];
    const original = proto.attachShadow as (this: Element, init: ShadowRootInit) => unknown;
    proto.attachShadow = function (this: Element, init: ShadowRootInit) {
      const r = original.call(this, init);
      results.push(r);
      return r;
    };
    const t = createShadowTracker({ proto });
    t.ensure();
    const got = attach('open');
    expect(got).toBe(results[0]);
  });

  it('keeps `this` and the arguments the page passed', () => {
    const seen: Array<{ self: unknown; args: unknown[] }> = [];
    proto.attachShadow = function (this: unknown, ...args: unknown[]) {
      seen.push({ self: this, args });
      return nativeAttach.call(this as Element, args[0] as ShadowRootInit);
    };
    createShadowTracker({ proto }).ensure();
    const host = document.createElement('div');
    const init = { mode: 'open' as const, delegatesFocus: true };
    (proto.attachShadow as (i: ShadowRootInit, extra: string) => unknown).call(host, init, 'extra');
    expect(seen).toHaveLength(1);
    expect(seen[0]?.self).toBe(host);
    expect(seen[0]?.args).toEqual([init, 'extra']);
    expect(seen[0]?.args[0]).toBe(init);
  });

  it('throws what the original throws and records nothing for the failed call', () => {
    const t = createShadowTracker({ proto });
    t.ensure();
    const host = document.body.appendChild(document.createElement('div'));
    attach('open', host);
    expect(() => attach('open', host)).toThrow(/already|shadow/i);
    expect(t.roots()).toHaveLength(1);
  });

  it('keeps the property descriptor (enumerable / writable / configurable), changing only the value', () => {
    const before = { enumerable: true, writable: false, configurable: true };
    Object.defineProperty(proto, 'attachShadow', { ...before, value: proto.attachShadow });
    const original = proto.attachShadow;
    createShadowTracker({ proto }).ensure();
    const d = Object.getOwnPropertyDescriptor(proto, 'attachShadow');
    expect(d?.enumerable).toBe(true);
    expect(d?.writable).toBe(false);
    expect(d?.configurable).toBe(true);
    expect(d?.value).not.toBe(original);
    expect(typeof d?.value).toBe('function');
  });

  it('keeps name and length, and calling the wrapper reaches the original', () => {
    const original = proto.attachShadow as (init: ShadowRootInit) => unknown;
    createShadowTracker({ proto }).ensure();
    const wrapped = proto.attachShadow as typeof original;
    expect(wrapped.name).toBe(original.name);
    expect(wrapped.length).toBe(original.length);
    expect(wrapped).not.toBe(original);
    // Stated limit: a callable Proxy's text is not the original's (see the file header).
    expect(typeof Function.prototype.toString.call(wrapped)).toBe('string');
  });

  it('forwards every other property read to the original', () => {
    const fn = Object.assign(() => undefined, { marker: 'x' });
    proto.attachShadow = fn;
    createShadowTracker({ proto }).ensure();
    expect((proto.attachShadow as { marker?: string }).marker).toBe('x');
  });

  it('is installed once: a second ensure() does not wrap the wrapper', () => {
    const t = createShadowTracker({ proto });
    t.ensure();
    const first = proto.attachShadow;
    t.ensure();
    t.roots();
    expect(proto.attachShadow).toBe(first);
  });

  it('wraps a page-defined attachShadow that existed BEFORE the bundle, and still calls it', () => {
    const calls: string[] = [];
    const nativeOnProto = proto.attachShadow as (this: Element, i: ShadowRootInit) => ShadowRoot;
    proto.attachShadow = function pageAttach(this: Element, init: ShadowRootInit) {
      calls.push(`page:${init.mode}`);
      return nativeOnProto.call(this, init);
    };
    const t = createShadowTracker({ proto });
    t.ensure();
    const root = attach('closed');
    expect(calls).toEqual(['page:closed']);
    expect(t.roots()).toEqual([root]);
    expect((proto.attachShadow as { name: string }).name).toBe('pageAttach');
  });

  it('re-wrapping swaps the page function for a Proxy over it (documented identity change)', () => {
    const t = createShadowTracker({ proto });
    t.ensure();
    const mine = function mine(this: Element, init: ShadowRootInit) {
      return nativeAttach.call(this, init);
    };
    proto.attachShadow = mine;
    t.roots();
    expect(proto.attachShadow).not.toBe(mine);
    expect((proto.attachShadow as { name: string }).name).toBe('mine');
  });

  it('re-wraps a page replacement made AFTER the bundle, from the next read of the roots', () => {
    const t = createShadowTracker({ proto });
    t.ensure();
    const ours = proto.attachShadow;
    const calls: string[] = [];
    // The page assigns its own function, which does NOT call ours.
    proto.attachShadow = function laterPage(this: Element, init: ShadowRootInit) {
      calls.push('laterPage');
      return nativeAttach.call(this, init);
    };
    expect(proto.attachShadow).not.toBe(ours);
    const missed = attach('closed'); // the gap: unobservable, documented
    expect(t.roots()).toEqual([]); // roots() runs ensure(), which wraps the replacement now...
    expect(proto.attachShadow).not.toBe(ours);
    const seen = attach('closed'); // ...so this one is recorded, and the page's function still ran
    expect(calls).toEqual(['laterPage', 'laterPage']);
    expect(t.roots()).toEqual([seen]);
    expect(t.roots()).not.toContain(missed);
  });

  it('a page that wraps OUR wrapper still lets the root through exactly once', () => {
    const t = createShadowTracker({ proto });
    t.ensure();
    const ours = proto.attachShadow as (this: Element, i: ShadowRootInit) => ShadowRoot;
    proto.attachShadow = function (this: Element, init: ShadowRootInit) {
      return ours.call(this, init);
    };
    const listener = vi.fn();
    t.subscribe(listener);
    const root = attach('closed');
    t.ensure();
    expect(t.roots()).toEqual([root]);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('several trackers in one realm (two copies of the module) share one wrapper chain that does not grow, and each records every root', () => {
    const a = createShadowTracker({ proto });
    const b = createShadowTracker({ proto });
    for (let i = 0; i < 3000; i++) {
      // A read re-checks the wrapper; each tracker used to wrap the other's wrapper on every read, until a call overflowed the stack.
      (i % 2 === 0 ? a : b).roots();
    }
    const first = attach('closed');
    expect(() => attach('closed')).not.toThrow();
    expect(a.all()).toContain(first);
    expect(b.all()).toContain(first);
    const chain = (proto.attachShadow as unknown as Record<symbol, unknown[]>)[
      Symbol.for('@bugsee/webview:attachShadow-chain')
    ];
    expect(chain).toHaveLength(2); // one entry per tracker, not one per read
  });

  it('a tracker is not fooled by a page function that merely claims to be a chain, and wraps over it', () => {
    const t = createShadowTracker({ proto });
    const page = function (this: Element, init: ShadowRootInit) {
      return nativeAttach.call(this, init);
    };
    Object.defineProperty(page, Symbol.for('@bugsee/webview:attachShadow-chain'), {
      value: [{}, {}], // a forged chain: it does not contain THIS tracker
    });
    proto.attachShadow = page;
    t.ensure();
    expect(proto.attachShadow).not.toBe(page);
    const root = attach('closed');
    expect(t.all()).toContain(root);
  });

  it('a page function with a hostile chain getter is wrapped over, not fatal', () => {
    const t = createShadowTracker({ proto });
    const page = function (this: Element, init: ShadowRootInit) {
      return nativeAttach.call(this, init);
    };
    Object.defineProperty(page, Symbol.for('@bugsee/webview:attachShadow-chain'), {
      get(): never {
        throw new Error('hostile chain');
      },
    });
    proto.attachShadow = page;
    expect(() => t.ensure()).not.toThrow();
    expect(proto.attachShadow).not.toBe(page);
    const wrapped = proto.attachShadow;
    t.ensure();
    t.ensure();
    expect(proto.attachShadow).toBe(wrapped); // its own wrapper is still recognised: not wrapped again on every read
    // another copy of the module reads the chain through our wrapper: a hostile getter beneath it must not take that read down
    expect(
      (wrapped as unknown as Record<symbol, unknown[]>)[
        Symbol.for('@bugsee/webview:attachShadow-chain')
      ],
    ).toHaveLength(1);
    const root = attach('closed');
    expect(t.all().includes(root)).toBe(true);
  });

  it('two trackers stay bounded over a page function whose chain key is non-configurable (a Proxy invariant)', () => {
    const errA = vi.fn();
    const errB = vi.fn();
    const a = createShadowTracker({ proto, onError: errA });
    const b = createShadowTracker({ proto, onError: errB });
    const page = function (this: Element, init: ShadowRootInit) {
      return nativeAttach.call(this, init);
    };
    Object.defineProperty(page, Symbol.for('@bugsee/webview:attachShadow-chain'), { value: [] });
    proto.attachShadow = page;
    for (let i = 0; i < 400; i++) {
      (i % 2 === 0 ? a : b).roots();
    }
    // each tracker wrapped a bounded number of times, then the first to reach its bound reported once and stopped:
    // the chain does not grow with reads (the other one finds the outermost wrapper its own and has nothing to do)
    expect(errA.mock.calls.length + errB.mock.calls.length).toBe(1);
    const key = Symbol.for('@bugsee/webview:attachShadow-chain');
    expect(() => (proto.attachShadow as unknown as Record<symbol, unknown>)[key]).not.toThrow(); // the invariant is honoured
    const settled = proto.attachShadow;
    a.roots();
    b.roots();
    expect(proto.attachShadow).toBe(settled);
    expect(() => attach('closed')).not.toThrow();
  });

  it('a page that replaced Array.prototype methods cannot make the chain check lie', () => {
    const a = createShadowTracker({ proto });
    const b = createShadowTracker({ proto });
    const includes = Array.prototype.includes;
    const iterator = Array.prototype[Symbol.iterator];
    Array.prototype.includes = (): boolean => false;
    Array.prototype[Symbol.iterator] = function* (): Generator<never> {
      // an empty iteration: a spread would lose every entry
    };
    try {
      for (let i = 0; i < 100; i++) {
        (i % 2 === 0 ? a : b).roots();
      }
      const chain = (proto.attachShadow as unknown as Record<symbol, unknown[]>)[
        Symbol.for('@bugsee/webview:attachShadow-chain')
      ];
      expect(chain?.length).toBe(2);
    } finally {
      Array.prototype.includes = includes;
      Array.prototype[Symbol.iterator] = iterator;
    }
  });

  it('a page that keeps replacing attachShadow is wrapped a bounded number of times, then reported once and left alone', () => {
    const onError = vi.fn();
    const t = createShadowTracker({ proto, onError });
    for (let i = 0; i < 200; i++) {
      const before = proto.attachShadow;
      proto.attachShadow = function (this: Element, init: ShadowRootInit) {
        return (before as (i: ShadowRootInit) => ShadowRoot).call(this, init);
      };
      t.ensure();
    }
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]?.[0] as Error).message).toContain('keeps being replaced');
  });

  it('a polyfill put back again and again (the same function) is never counted against the bound, and stays observed', () => {
    const onError = vi.fn();
    const t = createShadowTracker({ proto, onError });
    const polyfill = function (this: Element, init: ShadowRootInit) {
      return nativeAttach.call(this, init);
    };
    for (let i = 0; i < 300; i++) {
      proto.attachShadow = polyfill; // a route change re-applies it
      t.roots();
    }
    expect(onError).not.toHaveBeenCalled();
    const root = attach('closed');
    expect(t.all().includes(root)).toBe(true);
    const again = proto.attachShadow;
    t.ensure();
    expect(proto.attachShadow).toBe(again); // our wrapper for it, installed once, not nested
  });

  it('putting a known function back over a frozen property is told once and does not throw', () => {
    const onError = vi.fn();
    const t = createShadowTracker({ proto, onError });
    const polyfill = function (this: Element, init: ShadowRootInit) {
      return nativeAttach.call(this, init);
    };
    proto.attachShadow = polyfill;
    t.roots(); // wrapped, now known
    Object.defineProperty(proto, 'attachShadow', {
      value: polyfill,
      writable: false,
      configurable: false,
    });
    expect(() => t.roots()).not.toThrow();
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('exactly MAX_WRAPS distinct replacements are wrapped; the next is reported and left alone', () => {
    const onError = vi.fn();
    const t = createShadowTracker({ proto, onError });
    t.ensure(); // the first wrap (1)
    for (let i = 1; i < 64; i++) {
      proto.attachShadow = function (this: Element, init: ShadowRootInit) {
        return nativeAttach.call(this, init);
      };
      t.ensure();
    }
    expect(onError).not.toHaveBeenCalled();
    const last = function (this: Element, init: ShadowRootInit) {
      return nativeAttach.call(this, init);
    };
    proto.attachShadow = last;
    t.ensure();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(proto.attachShadow).toBe(last);
  });

  it('a forged huge chain length neither hangs the check nor the chain read', () => {
    const t = createShadowTracker({ proto });
    const page = function (this: Element, init: ShadowRootInit) {
      return nativeAttach.call(this, init);
    };
    const forged: unknown[] = [];
    forged.length = 2 ** 32 - 1; // sparse: a loop that trusts `length` runs four billion times
    Object.defineProperty(page, Symbol.for('@bugsee/webview:attachShadow-chain'), {
      value: forged,
      configurable: true,
    });
    proto.attachShadow = page;
    const started = cpuNowMs();
    t.ensure();
    const chain = (proto.attachShadow as unknown as Record<symbol, unknown[]>)[
      Symbol.for('@bugsee/webview:attachShadow-chain')
    ];
    expect(cpuNowMs() - started).toBeLessThan(2000);
    expect(chain?.length).toBe(256); // us first, then the forged entries cut to fit MAX_CHAIN
  });

  it('a chain full of junk (MAX_CHAIN entries) never pushes a tracker out of the read window: a later polyfill is still tracked by both', () => {
    const a = createShadowTracker({ proto });
    const b = createShadowTracker({ proto });
    const page = function (this: Element, init: ShadowRootInit) {
      return nativeAttach.call(this, init);
    };
    Object.defineProperty(page, Symbol.for('@bugsee/webview:attachShadow-chain'), {
      value: Array.from({ length: 256 }, () => ({})),
      configurable: true,
    });
    proto.attachShadow = page;
    for (let i = 0; i < 400; i++) {
      (i % 2 === 0 ? a : b).roots();
    }
    // neither tracker gave up: a polyfill installed afterwards is wrapped and its closed root seen by both
    const polyfill = function (this: Element, init: ShadowRootInit) {
      return nativeAttach.call(this, init);
    };
    proto.attachShadow = polyfill;
    a.roots();
    b.roots();
    const root = attach('closed');
    expect(a.all().includes(root)).toBe(true);
    expect(b.all().includes(root)).toBe(true);
  });

  it('an index setter a page put on Array.prototype cannot swallow the chain entries', () => {
    const a = createShadowTracker({ proto });
    const b = createShadowTracker({ proto });
    const trapped: unknown[] = [];
    Object.defineProperty(Array.prototype, '0', {
      configurable: true,
      get: () => undefined,
      set: (v: unknown) => {
        trapped.push(v);
      },
    });
    let entry: unknown;
    let length: unknown;
    try {
      for (let i = 0; i < 20; i++) {
        (i % 2 === 0 ? a : b).roots();
      }
      const chain = (proto.attachShadow as unknown as Record<symbol, unknown[]>)[
        Symbol.for('@bugsee/webview:attachShadow-chain')
      ];
      entry = Object.getOwnPropertyDescriptor(chain, '0')?.value;
      length = chain?.length;
    } finally {
      delete (Array.prototype as unknown as Record<string, unknown>)['0']; // before any assertion: a trap on every array breaks them
    }
    expect(entry).toBeDefined();
    expect(length).toBe(2);
    expect(trapped.length).toBe(0); // the page never saw our identity
  });

  it('leaves an accessor property alone', () => {
    const get = vi.fn(() => nativeAttach);
    Object.defineProperty(proto, 'attachShadow', { get, configurable: true });
    const onError = vi.fn();
    const t = createShadowTracker({ proto, onError });
    t.ensure();
    t.ensure();
    expect(Object.getOwnPropertyDescriptor(proto, 'attachShadow')?.get).toBe(get);
    expect(get).toHaveBeenCalledTimes(1); // asked once, not on every read
    expect(onError).toHaveBeenCalledTimes(1); // told once per getter (not on every read)
    expect(String((onError.mock.calls[0]?.[0] as Error).message)).toContain('closed shadow roots');
  });

  describe('an accessor attachShadow', () => {
    const native = function (this: Element, init: ShadowRootInit) {
      return nativeAttach.call(this, init);
    };
    it('is retried: a lazy polyfill that later becomes a function gets wrapped, and its roots are tracked', () => {
      Object.defineProperty(proto, 'attachShadow', { configurable: true, get: () => native });
      const onError = vi.fn();
      const t = createShadowTracker({ proto, onError });
      t.ensure();
      t.roots();
      expect(onError).toHaveBeenCalledTimes(1);
      Object.defineProperty(proto, 'attachShadow', {
        configurable: true,
        writable: true,
        value: native,
      });
      const root = attach('closed');
      expect(t.roots()).toEqual([]); // the gap: created before the next ensure()
      const later = attach('closed');
      expect(t.roots()).toEqual([later]);
      expect(proto.attachShadow).not.toBe(native);
      expect(root).toBeDefined();
      expect(onError).toHaveBeenCalledTimes(1);
    });

    it('is reported once per distinct getter, not on every read', () => {
      const onError = vi.fn();
      const t = createShadowTracker({ proto, onError });
      Object.defineProperty(proto, 'attachShadow', { configurable: true, get: () => native });
      t.roots();
      t.roots();
      expect(onError).toHaveBeenCalledTimes(1);
      Object.defineProperty(proto, 'attachShadow', { configurable: true, get: () => native });
      t.roots();
      expect(onError).toHaveBeenCalledTimes(2);
    });

    it('calls the getter on a throwaway receiver, never on the prototype itself', () => {
      let receiver: unknown;
      let receiverProto: unknown;
      Object.defineProperty(proto, 'attachShadow', {
        configurable: true,
        get(this: unknown) {
          if (receiver === undefined) {
            receiver = this; // the first call is ours; vitest's own equality probing may call the getter later
            receiverProto = Object.getPrototypeOf(this);
          }
          Object.defineProperty(this, 'attachShadow', { value: native, configurable: true }); // a lazy-binding polyfill
          return native;
        },
      });
      createShadowTracker({ proto, onError: vi.fn() }).roots();
      expect(receiver === proto).toBe(false);
      expect(receiverProto === proto).toBe(true); // a child of the prototype, so the page still sees its own `this` chain
      expect(Object.getOwnPropertyDescriptor(proto, 'attachShadow')?.get).toBeTypeOf('function'); // still the accessor
    });

    it('is NOT reported when the getter hands out our own wrapper (a page wrapped ours behind an accessor)', () => {
      const onError = vi.fn();
      const t = createShadowTracker({ proto, onError });
      t.ensure();
      const ours = proto.attachShadow;
      Object.defineProperty(proto, 'attachShadow', { configurable: true, get: () => ours });
      t.roots();
      expect(onError).not.toHaveBeenCalled();
    });

    it('is reported when the getter throws, and a throwing getter does not break the read', () => {
      const onError = vi.fn();
      const t = createShadowTracker({ proto, onError });
      Object.defineProperty(proto, 'attachShadow', {
        configurable: true,
        get: () => {
          throw new Error('getter');
        },
      });
      expect(() => t.roots()).not.toThrow();
      expect(onError).toHaveBeenCalledTimes(1);
    });
  });

  it('leaves a non-function property alone', () => {
    proto.attachShadow = 42;
    const onError = vi.fn();
    createShadowTracker({ proto, onError }).ensure();
    expect(proto.attachShadow).toBe(42);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('does nothing when there is no attachShadow at all', () => {
    delete (proto as { attachShadow?: unknown }).attachShadow;
    const onError = vi.fn();
    const t = createShadowTracker({ proto, onError });
    t.ensure();
    expect('attachShadow' in proto).toBe(false);
    expect(onError).not.toHaveBeenCalled();
  });

  it('a frozen prototype is reported once and never retried or thrown at the page', () => {
    const original = proto.attachShadow;
    Object.freeze(proto);
    const onError = vi.fn();
    const t = createShadowTracker({ proto, onError });
    expect(() => t.ensure()).not.toThrow();
    t.ensure();
    t.roots();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(proto.attachShadow).toBe(original);
  });

  it('is a no-op in a realm with no Element (no throw, no roots)', () => {
    const el = (globalThis as { Element?: unknown }).Element;
    (globalThis as { Element?: unknown }).Element = undefined;
    try {
      const t = createShadowTracker({});
      t.ensure();
      expect(t.roots()).toEqual([]);
    } finally {
      (globalThis as { Element?: unknown }).Element = el;
    }
  });

  it('a throwing subscriber is contained: the page call still returns the root', () => {
    const onError = vi.fn();
    const t = createShadowTracker({ proto, onError });
    t.ensure();
    t.subscribe(() => {
      throw new Error('boom');
    });
    const root = attach('open');
    expect(root).toBeInstanceOf(ShadowRoot);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(t.roots()).toEqual([root]); // recorded before the subscriber ran
  });

  it('notifies each new root once, and not after unsubscribe', () => {
    const t = createShadowTracker({ proto });
    t.ensure();
    const listener = vi.fn();
    const off = t.subscribe(listener);
    const a = attach('open');
    expect(listener).toHaveBeenCalledWith(a);
    off();
    attach('open');
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('ignores a non-object return value', () => {
    proto.attachShadow = () => 7;
    const t = createShadowTracker({ proto });
    t.ensure();
    expect((proto.attachShadow as () => unknown)()).toBe(7);
    expect(t.roots()).toEqual([]);
  });
});

describe('roots()', () => {
  it('drops a root whose host is disconnected and brings it back on reattach', () => {
    const t = createShadowTracker({ proto });
    t.ensure();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = attach('closed', host);
    expect(t.roots()).toEqual([root]);
    host.remove();
    expect(t.roots()).toEqual([]);
    document.body.appendChild(host);
    expect(t.roots()).toEqual([root]);
  });

  it('answers a root without a host (a fake) as live', () => {
    const t = createShadowTracker({ proto });
    const fake = { querySelectorAll: () => [] } as unknown as QueryRoot;
    t.discover({ shadowRoot: fake });
    expect(t.roots()).toEqual([fake]);
  });

  it('forgets a root the garbage collector reclaimed', () => {
    const live = { querySelectorAll: () => [] } as unknown as QueryRoot;
    let alive = true;
    const Original = (globalThis as { WeakRef?: unknown }).WeakRef;
    (globalThis as { WeakRef?: unknown }).WeakRef = class {
      constructor(private v: QueryRoot) {}
      deref(): QueryRoot | undefined {
        return alive ? this.v : undefined;
      }
    };
    try {
      const t = createShadowTracker({ proto });
      t.discover({ shadowRoot: live });
      expect(t.roots()).toEqual([live]);
      alive = false;
      expect(t.roots()).toEqual([]);
      alive = true;
      expect(t.roots()).toEqual([]); // dropped for good, not merely hidden
    } finally {
      (globalThis as { WeakRef?: unknown }).WeakRef = Original;
    }
  });

  it('holds the root strongly when the engine has no WeakRef', () => {
    const Original = (globalThis as { WeakRef?: unknown }).WeakRef;
    (globalThis as { WeakRef?: unknown }).WeakRef = undefined;
    try {
      const t = createShadowTracker({ proto });
      t.ensure();
      const root = attach('closed');
      expect(t.roots()).toEqual([root]);
    } finally {
      (globalThis as { WeakRef?: unknown }).WeakRef = Original;
    }
  });
});

describe('discover()', () => {
  it('finds open roots that predate the wrapper, nested ones included, closed ones not', () => {
    // Built with the NATIVE attachShadow: the tracker never saw these.
    const outer = document.createElement('div');
    document.body.appendChild(outer);
    const outerRoot = nativeAttach.call(outer, { mode: 'open' });
    const inner = document.createElement('section');
    outerRoot.appendChild(inner);
    const innerRoot = nativeAttach.call(inner, { mode: 'open' });
    const closedHost = document.createElement('div');
    document.body.appendChild(closedHost);
    nativeAttach.call(closedHost, { mode: 'closed' });

    const t = createShadowTracker({ proto });
    t.discover(document);
    expect(new Set(t.roots())).toEqual(new Set([outerRoot, innerRoot]));
  });

  it('finds the open root of the node itself (an added host), and recurses below it', () => {
    const host = document.createElement('div');
    const root = nativeAttach.call(host, { mode: 'open' });
    const t = createShadowTracker({ proto });
    t.discover(host);
    expect(t.roots()).toEqual([]); // not connected yet
    document.body.appendChild(host);
    expect(t.roots()).toEqual([root]);
  });

  it('tells a caller of the node and of every element under it, and answers false where it could not read', () => {
    const t = createShadowTracker({ proto: {} });
    const inner = { shadowRoot: null };
    const node = { shadowRoot: null, querySelectorAll: () => [inner] };
    const looks: unknown[] = [];
    expect(t.discover(node, (element) => looks.push(element))).toBe(true);
    expect(looks).toEqual([node, inner]);
    const unreadable = {
      shadowRoot: null,
      querySelectorAll: () => {
        throw new Error('query');
      },
    };
    expect(t.discover(unreadable)).toBe(false);
    const own = {
      get shadowRoot(): never {
        throw new Error('root');
      },
    };
    expect(t.discover(own)).toBe(false);
  });

  it('records a root once however often it is discovered', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    nativeAttach.call(host, { mode: 'open' });
    const t = createShadowTracker({ proto });
    const listener = vi.fn();
    t.subscribe(listener);
    t.discover(document);
    t.discover(document);
    t.discover(host);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('ignores nodes that cannot be scanned (text nodes, null) and reports a hostile getter', () => {
    const onError = vi.fn();
    const t = createShadowTracker({ proto, onError });
    expect(() => {
      t.discover(undefined);
      t.discover(document.createTextNode('x'));
    }).not.toThrow();
    expect(onError).not.toHaveBeenCalled();
    const hostile = {
      get shadowRoot(): never {
        throw new Error('hostile');
      },
    };
    expect(() => t.discover(hostile)).not.toThrow();
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('works without an onError sink', () => {
    const t = createShadowTracker({ proto });
    expect(() =>
      t.discover({
        get shadowRoot(): never {
          throw new Error('hostile');
        },
      }),
    ).not.toThrow();
  });
});

describe('the shared tracker error sink', () => {
  const hostile = {
    get shadowRoot(): never {
      throw new Error('hostile');
    },
  };
  it('reports to the sink, holds failures that happen before one is set and replays them (at most 5)', () => {
    const t = getShadowTracker();
    setShadowErrorSink(undefined);
    const seen: unknown[] = [];
    for (let i = 0; i < 8; i++) {
      t.discover(hostile); // the bundle is evaluated and a page misbehaves before launch() names a sink
    }
    expect(seen).toHaveLength(0);
    setShadowErrorSink((e) => seen.push(e));
    expect(seen).toHaveLength(5); // replayed, bounded
    t.discover(hostile);
    expect(seen).toHaveLength(6); // and live from then on
    setShadowErrorSink(undefined);
    setShadowErrorSink((e) => seen.push(e));
    expect(seen).toHaveLength(6); // replayed once, not again
  });

  it('a released sink (stopped client) drops later failures instead of holding them for the next session', () => {
    const t = getShadowTracker();
    const mine = (): void => undefined;
    setShadowErrorSink(mine);
    clearShadowErrorSink(mine);
    t.discover(hostile); // after the stop: dropped, not held
    const seen: unknown[] = [];
    setShadowErrorSink((e) => seen.push(e));
    expect(seen).toHaveLength(0);
    setShadowErrorSink(undefined);
  });

  it('a client without onError: its failures are held while it runs, dropped when it stops, and holding resumes for the next', () => {
    const t = getShadowTracker();
    const mine = (): void => undefined;
    setShadowErrorSink(mine);
    clearShadowErrorSink(mine); // released
    setShadowErrorSink(undefined); // a new client, no onError: no longer released
    t.discover(hostile); // held
    const heldFor: unknown[] = [];
    setShadowErrorSink((e) => heldFor.push(e)); // (a sink arriving replays what was held)
    expect(heldFor).toHaveLength(1);
    setShadowErrorSink(undefined);
    t.discover(hostile); // held again
    clearShadowErrorSink(undefined); // stops: dropped
    const next: unknown[] = [];
    setShadowErrorSink((e) => next.push(e));
    expect(next).toHaveLength(0);
    setShadowErrorSink(undefined);
  });
});

describe('without WeakRef the strong list is bounded', () => {
  const noWeakRef = (run: () => void): void => {
    const Original = (globalThis as { WeakRef?: unknown }).WeakRef;
    (globalThis as { WeakRef?: unknown }).WeakRef = undefined;
    try {
      run();
    } finally {
      (globalThis as { WeakRef?: unknown }).WeakRef = Original;
    }
  };
  const fakeRoot = (open: boolean, connected: boolean) => {
    const host: { isConnected: boolean; shadowRoot: unknown } = {
      isConnected: connected,
      shadowRoot: null,
    };
    const root = { querySelectorAll: () => [], host } as unknown as QueryRoot;
    if (open) {
      host.shadowRoot = root;
    }
    return { root, host };
  };

  it('forgets disconnected OPEN roots (host.shadowRoot finds them again) and never a CLOSED one', () => {
    noWeakRef(() => {
      const t = createShadowTracker({ proto });
      const closed = fakeRoot(false, false);
      const open = fakeRoot(true, false);
      t.discover({ shadowRoot: closed.root });
      t.discover({ shadowRoot: open.root });
      for (let i = 0; i < 2100; i++) {
        t.discover({ shadowRoot: fakeRoot(true, false).root });
      }
      closed.host.isConnected = true;
      open.host.isConnected = true;
      const roots = t.roots();
      expect(roots).toContain(closed.root); // unrecoverable once forgotten: kept
      expect(roots).not.toContain(open.root); // forgotten ...
      t.discover({ shadowRoot: open.root }); // ... and found again by the next scan
      expect(t.roots()).toContain(open.root);
    });
  });

  it('a host whose shadowRoot getter throws during the prune is kept, reported, and does not abort the add', () => {
    noWeakRef(() => {
      const errors: unknown[] = [];
      const t = createShadowTracker({ proto, onError: (e) => errors.push(e) });
      const hostile = {
        isConnected: false,
        get shadowRoot(): never {
          throw new Error('hostile-prune');
        },
      };
      const hostileRoot = { querySelectorAll: () => [], host: hostile } as unknown as QueryRoot;
      t.discover({ shadowRoot: hostileRoot });
      const seen: unknown[] = [];
      t.subscribe((r) => seen.push(r));
      for (let i = 0; i < 2100; i++) {
        t.discover({ shadowRoot: fakeRoot(true, false).root });
      }
      expect(errors.some((e) => (e as Error).message === 'hostile-prune')).toBe(true);
      expect(t.all().includes(hostileRoot)).toBe(true);
      expect(seen.length > 2000).toBe(true); // every add still notified its listeners
    });
  });

  it('keeps connected roots through the prune', () => {
    noWeakRef(() => {
      const t = createShadowTracker({ proto });
      const keeper = fakeRoot(true, true);
      t.discover({ shadowRoot: keeper.root });
      for (let i = 0; i < 2100; i++) {
        t.discover({ shadowRoot: fakeRoot(true, false).root });
      }
      expect(t.roots()).toEqual([keeper.root]);
    });
  });
});

describe('dead refs are compacted without a source reading roots()', () => {
  it('drops collected roots once the list reaches the compaction size', () => {
    const Original = (globalThis as { WeakRef?: unknown }).WeakRef;
    let alive = true;
    (globalThis as { WeakRef?: unknown }).WeakRef = class {
      constructor(private v: QueryRoot) {}
      deref(): QueryRoot | undefined {
        return alive ? this.v : undefined;
      }
    };
    try {
      const t = createShadowTracker({ proto });
      for (let i = 0; i < 511; i++) {
        t.discover({ shadowRoot: { querySelectorAll: () => [] } });
      }
      alive = false;
      t.discover({ shadowRoot: { querySelectorAll: () => [] } }); // the 512th: compaction runs
      alive = true;
      expect(t.all()).toEqual([]); // the dead ones are gone for good, not merely hidden
    } finally {
      (globalThis as { WeakRef?: unknown }).WeakRef = Original;
    }
  });
});

describe('all()', () => {
  it('lists connected and disconnected roots, roots() only the connected ones', () => {
    const t = createShadowTracker({ proto });
    t.ensure();
    const h = document.body.appendChild(document.createElement('div'));
    const connected = attach('closed', h);
    const loose = (proto.attachShadow as (i: ShadowRootInit) => ShadowRoot).call(
      document.createElement('div'),
      { mode: 'closed' },
    );
    expect(t.all()).toEqual([connected, loose]);
    expect(t.roots()).toEqual([connected]);
  });
});

describe('getShadowTracker()', () => {
  it('is one tracker per realm, installed over the real Element.prototype', () => {
    const t = getShadowTracker();
    expect(getShadowTracker()).toBe(t);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = host.attachShadow({ mode: 'closed' });
    expect(t.roots()).toContain(root);
    expect(seq).toBeGreaterThan(0);
  });
});

describe('a tracker made after the page shadowed Set (#907)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('still keeps its subscribers: a child realm’s tracker is made long after load', () => {
    const NativeSet = Set;
    // (an immutable set: `add` answers a new one, and nothing throws)
    vi.stubGlobal(
      'Set',
      class {
        add(): unknown {
          return new NativeSet();
        }
      },
    );
    class Host {
      attachShadow(_init: unknown): object {
        return { nodeType: 11 };
      }
    }
    const tracker = createShadowTracker({ proto: Host.prototype as never });
    vi.stubGlobal('Set', NativeSet);
    const seen: unknown[] = [];
    tracker.subscribe((root) => seen.push(root));
    tracker.ensure();
    new Host().attachShadow({ mode: 'open' });
    expect(seen).toHaveLength(1);
  });
});
