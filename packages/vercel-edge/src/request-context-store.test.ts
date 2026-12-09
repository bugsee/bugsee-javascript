import type { RequestContext } from '@bugsee/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEdgeRequestContextStore, type RunScopedStore } from './request-context-store';

const ctx = (over: Partial<RequestContext> = {}): RequestContext => ({ contextId: 'c1', ...over });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('createEdgeRequestContextStore', () => {
  it('reads the active context via getCurrent + runs work within a context', () => {
    const store = createEdgeRequestContextStore({ storage: makeSingleSlot() });
    expect(store.getCurrent()).toBeUndefined();
    const seen = store.run(ctx({ contextId: 'r1' }), () => store.getCurrent()?.contextId);
    expect(seen).toBe('r1');
    expect(store.getCurrent()).toBeUndefined(); // restored after run
  });

  it('sets user / attribute / trace on the ACTIVE context only', () => {
    const store = createEdgeRequestContextStore({ storage: makeSingleSlot() });
    const c = ctx();
    store.run(c, () => {
      store.setUser('alice@example.com');
      store.setAttribute('plan', 'pro');
      store.setTrace({ traceId: 't', spanId: 's', sampled: true });
    });
    expect(c.user).toBe('alice@example.com');
    expect(c.attributes).toEqual({ plan: 'pro' });
    expect(c.trace).toEqual({ traceId: 't', spanId: 's', sampled: true });
  });

  it('mutators are no-ops when no context is open', () => {
    const store = createEdgeRequestContextStore({ storage: makeSingleSlot() });
    expect(() => {
      store.setUser('x');
      store.setAttribute('k', 1);
      store.setTrace({ traceId: 't', spanId: 's', sampled: false });
    }).not.toThrow();
    expect(store.getCurrent()).toBeUndefined();
  });

  it('accumulates multiple attributes on the active context', () => {
    const store = createEdgeRequestContextStore({ storage: makeSingleSlot() });
    const c = ctx();
    store.run(c, () => {
      store.setAttribute('a', 1);
      store.setAttribute('b', 2);
    });
    expect(c.attributes).toEqual({ a: 1, b: 2 });
  });

  // Round 20 (item 4), the node store's round-19 fix mirrored: the app owns the context object and may leave anything in `attributes`
  // (it is the very object `runInEdgeContext({ attributes })` was given). setAttribute threw "object is not extensible" into the app on
  // a frozen one. It now never throws: written in place when it can be, else the store installs its own map.
  describe('setAttribute on a hostile `attributes` value never throws (round 20)', () => {
    const revoked = (): unknown => {
      const r = Proxy.revocable({}, {});
      r.revoke();
      return r.proxy;
    };
    const cases: Array<[string, () => unknown, Record<string, unknown>]> = [
      ['frozen', () => Object.freeze({ tenant: 'acme' }), { tenant: 'acme' }],
      ['a number', () => 42, {}],
      ['a revoked Proxy', revoked, {}],
      ['a BigInt', () => 10n, {}],
      ['a Symbol', () => Symbol('s'), {}],
      ['null', () => null, {}],
      [
        'a frozen object whose getter throws',
        () =>
          Object.freeze({
            get bad(): string {
              throw new Error('getter');
            },
          }),
        {},
      ],
    ];
    it.each(
      cases,
    )('%s: the store replaces it with its own map, keeping the readable entries', (_n, make, kept) => {
      const errors: unknown[] = [];
      const store = createEdgeRequestContextStore({
        storage: makeSingleSlot(),
        onError: (e) => errors.push(e),
      });
      const c = { contextId: 'c1', attributes: make() } as unknown as RequestContext;
      store.run(c, () => {
        expect(() => store.setAttribute('http.route', '/x')).not.toThrow();
        store.setAttribute('second', 2);
      });
      expect(c.attributes).toEqual({ ...kept, 'http.route': '/x', second: 2 });
      expect(Object.isFrozen(c.attributes)).toBe(false);
      expect(errors).toEqual([]); // repaired, not dropped: nothing to tell
    });

    it('a writable attributes object is written in place (same identity)', () => {
      const attributes = { tenant: 'acme' };
      const store = createEdgeRequestContextStore({ storage: makeSingleSlot() });
      const c: RequestContext = { contextId: 'c1', attributes };
      store.run(c, () => store.setAttribute('k', 'v'));
      expect(c.attributes).toBe(attributes);
      expect(attributes).toEqual({ tenant: 'acme', k: 'v' });
    });

    it('a frozen CONTEXT drops the write and tells onError exactly once per store', () => {
      const errors: unknown[] = [];
      const store = createEdgeRequestContextStore({
        storage: makeSingleSlot(),
        onError: (e) => errors.push(e),
      });
      const c = Object.freeze({ contextId: 'c1', attributes: Object.freeze({}) }) as RequestContext;
      store.run(c, () => {
        expect(() => store.setAttribute('a', 1)).not.toThrow();
        expect(() => store.setAttribute('b', 2)).not.toThrow();
      });
      expect(c.attributes).toEqual({});
      expect(errors).toHaveLength(1);
      expect(errors[0]).toBeInstanceOf(TypeError);
    });

    it('a frozen context with no sink drops silently; a throwing sink is contained', () => {
      const c = Object.freeze({ contextId: 'c1' }) as RequestContext;
      const silent = createEdgeRequestContextStore({ storage: makeSingleSlot() });
      const throwing = createEdgeRequestContextStore({
        storage: makeSingleSlot(),
        onError: () => {
          throw new Error('sink');
        },
      });
      silent.run(c, () => expect(() => silent.setAttribute('a', 1)).not.toThrow());
      throwing.run(c, () => expect(() => throwing.setAttribute('a', 1)).not.toThrow());
      expect(c.attributes).toBeUndefined();
    });

    it('a context whose `attributes` read throws drops the write instead of throwing', () => {
      const errors: unknown[] = [];
      const store = createEdgeRequestContextStore({
        storage: makeSingleSlot(),
        onError: (e) => errors.push(e),
      });
      const c = new Proxy({ contextId: 'c1' } as RequestContext, {
        get: (target, key) => {
          if (key === 'attributes') throw new Error('read refused');
          return Reflect.get(target, key);
        },
      });
      store.run(c, () => expect(() => store.setAttribute('a', 1)).not.toThrow());
      expect(errors).toEqual([new Error('read refused')]);
    });

    it('the onError option is read like every other option (a hostile options object is ignored)', () => {
      const errors: unknown[] = [];
      const options = Object.defineProperty({ storage: makeSingleSlot() }, 'onError', {
        enumerable: true,
        get() {
          throw new Error('onError getter');
        },
      });
      const store = createEdgeRequestContextStore(options as never);
      const c = Object.freeze({ contextId: 'c1' }) as RequestContext;
      store.run(c, () => expect(() => store.setAttribute('a', 1)).not.toThrow());
      expect(errors).toEqual([]);
    });
  });

  // Round 22 (the node store's, mirrored): a value the manifest would leave out replaced the previous request value, and the GLOBAL
  // value then showed through under the key. Refused when set, as the global setAttribute refuses it; told once per store.
  describe('setAttribute refuses what the manifest would leave out (round 22)', () => {
    const tooLong = 'x'.repeat(1025);

    it.each([
      ['a string of 1,025 characters', tooLong],
      ['a list whose strings add up to 1,025 characters', ['a'.repeat(512), 'b'.repeat(513)]],
      ['a value that is not an attribute value', { nested: true }],
    ])('refuses %s: the previous value is kept, onError told once per store', (_label, value) => {
      const errors: unknown[] = [];
      const store = createEdgeRequestContextStore({
        storage: makeSingleSlot(),
        onError: (e) => errors.push(e),
      });
      const c = ctx({ attributes: { plan: 'pro' } });
      store.run(c, () => {
        store.setAttribute('plan', value as never);
        store.setAttribute('fresh', value as never);
      });
      expect(c.attributes).toEqual({ plan: 'pro' });
      expect(errors).toHaveLength(1);
      expect((errors[0] as Error).message).toMatch(
        /^setAttribute: ignoring a value .*\(the attribute is left as it was\)$/,
      );
    });

    it('keeps exactly 1,024 characters, a list as a copy; a throwing sink is contained', () => {
      const store = createEdgeRequestContextStore({
        storage: makeSingleSlot(),
        onError: () => {
          throw new Error('sink');
        },
      });
      const list = ['a'.repeat(512), 'b'.repeat(512)];
      const c = ctx();
      store.run(c, () => {
        store.setAttribute('s', 'y'.repeat(1024));
        store.setAttribute('l', list);
        expect(() => store.setAttribute('s', tooLong)).not.toThrow();
      });
      list.push('later');
      expect(c.attributes).toEqual({ s: 'y'.repeat(1024), l: ['a'.repeat(512), 'b'.repeat(512)] });
    });

    it('a list set where the store installs its own map (frozen attributes) is a COPY too', () => {
      const store = createEdgeRequestContextStore({ storage: makeSingleSlot() });
      const list = ['a'];
      const c = ctx({ attributes: Object.freeze({ k: 'v' }) });
      store.run(c, () => store.setAttribute('l', list));
      list.push('later');
      expect(c.attributes).toEqual({ k: 'v', l: ['a'] });
    });

    it('the refused-value tell and the refused-write tell are each told once', () => {
      const errors: unknown[] = [];
      const store = createEdgeRequestContextStore({
        storage: makeSingleSlot(),
        onError: (e) => errors.push(e),
      });
      const frozen = Object.freeze({ contextId: 'c1', attributes: Object.freeze({}) });
      store.run(frozen as RequestContext, () => {
        store.setAttribute('a', tooLong);
        store.setAttribute('a', 1);
        store.setAttribute('b', tooLong);
        store.setAttribute('b', 2);
      });
      expect(errors).toHaveLength(2);
      expect((errors[0] as Error).message).toMatch(/longer than 1024/);
      expect(errors[1]).toBeInstanceOf(TypeError);
    });
  });

  it("the impl's single-slot fallback restores its slot when run's fn THROWS (no permanent poisoning)", () => {
    vi.stubGlobal('AsyncLocalStorage', undefined); // force the impl's createSingleSlotStore (the real fallback)
    const store = createEdgeRequestContextStore({ logger: { warnOnce: vi.fn() } });
    expect(() =>
      store.run(ctx({ contextId: 'boom' }), () => {
        throw new Error('handler failed');
      }),
    ).toThrow('handler failed');
    // the slot MUST be restored to undefined — a later request in this isolate must not observe the dead context
    expect(store.getCurrent()).toBeUndefined();
  });

  it("the impl's single-slot fallback save/restores across NESTED runs (and clears after)", () => {
    vi.stubGlobal('AsyncLocalStorage', undefined); // force the impl's createSingleSlotStore (the real path)
    const store = createEdgeRequestContextStore({ logger: { warnOnce: vi.fn() } });
    const outer = ctx({ contextId: 'outer' });
    const inner = ctx({ contextId: 'inner' });
    const trail: (string | undefined)[] = [];
    store.run(outer, () => {
      trail.push(store.getCurrent()?.contextId); // outer
      store.run(inner, () => trail.push(store.getCurrent()?.contextId)); // inner
      trail.push(store.getCurrent()?.contextId); // outer again (restored, not 'inner')
    });
    expect(trail).toEqual(['outer', 'inner', 'outer']);
    expect(store.getCurrent()).toBeUndefined(); // restored to nothing after the outer run
  });

  it('uses globalThis.AsyncLocalStorage when present (run()-only — never enterWith)', () => {
    // a fake ALS exposing only the WinterCG subset: run + getStore (NO enterWith).
    const calls: string[] = [];
    class FakeALS {
      #slot: RequestContext | undefined;
      getStore() {
        return this.#slot;
      }
      run<R>(store: RequestContext, fn: () => R): R {
        calls.push('run');
        const prev = this.#slot;
        this.#slot = store;
        try {
          return fn();
        } finally {
          this.#slot = prev;
        }
      }
    }
    vi.stubGlobal('AsyncLocalStorage', FakeALS);
    const store = createEdgeRequestContextStore();
    const seen = store.run(ctx({ contextId: 'als' }), () => store.getCurrent()?.contextId);
    expect(seen).toBe('als');
    expect(calls).toEqual(['run']); // went through the real ALS, not the fallback
  });

  it('falls back to the single-slot store + warns ONCE when AsyncLocalStorage is absent', () => {
    vi.stubGlobal('AsyncLocalStorage', undefined);
    const warnOnce = vi.fn();
    const store = createEdgeRequestContextStore({ logger: { warnOnce } });
    expect(warnOnce).toHaveBeenCalledTimes(1);
    expect(warnOnce.mock.calls[0]?.[0]).toMatch(/AsyncLocalStorage/);
    // still functional via the fallback
    expect(store.run(ctx({ contextId: 'fb' }), () => store.getCurrent()?.contextId)).toBe('fb');
  });

  it('never throws at construction when the AsyncLocalStorage constructor throws', () => {
    class HostileALS {
      constructor() {
        throw new Error('no compat flag');
      }
    }
    vi.stubGlobal('AsyncLocalStorage', HostileALS);
    const warnOnce = vi.fn();
    let store: ReturnType<typeof createEdgeRequestContextStore> | undefined;
    expect(() => {
      store = createEdgeRequestContextStore({ logger: { warnOnce } });
    }).not.toThrow();
    expect(warnOnce).toHaveBeenCalledTimes(1); // degraded to the fallback
    expect(store?.run(ctx({ contextId: 'z' }), () => store?.getCurrent()?.contextId)).toBe('z');
  });
});

// A local single-slot RunScopedStore for the store-logic tests (independent of the probe).
function makeSingleSlot(): RunScopedStore<RequestContext> {
  let slot: RequestContext | undefined;
  return {
    getStore: () => slot,
    run(store, fn) {
      const prev = slot;
      slot = store;
      try {
        return fn();
      } finally {
        slot = prev;
      }
    },
  };
}
