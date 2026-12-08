import type { ContextProvider, RequestContext } from '@bugsee/core';
import { describe, expect, it } from 'vitest';
import { createNodeRequestContextStore, RequestContextStoreToken } from './request-context-store';

describe('createNodeRequestContextStore', () => {
  it('mints a stable RequestContextStoreToken', () => {
    expect(RequestContextStoreToken.name).toBe('node-request-context-store');
  });

  it('has no current context outside of run()', () => {
    const store = createNodeRequestContextStore();
    expect(store.getCurrent()).toBeUndefined();
  });

  it('exposes the context inside run() and restores undefined after it returns', () => {
    const store = createNodeRequestContextStore();
    const ctx: RequestContext = { contextId: 'c1' };
    const inside = store.run(ctx, () => store.getCurrent());
    expect(inside).toBe(ctx);
    expect(store.getCurrent()).toBeUndefined();
  });

  it('run() returns the callback result', () => {
    const store = createNodeRequestContextStore();
    expect(store.run({ contextId: 'c1' }, () => 42)).toBe(42);
  });

  it('setUser / setAttribute / setTrace mutate the current context', () => {
    const store = createNodeRequestContextStore();
    const ctx: RequestContext = { contextId: 'c1' };
    store.run(ctx, () => {
      store.setUser('alice@x.com');
      store.setAttribute('route', '/pay');
      store.setAttribute('retries', 2);
      store.setTrace({ traceId: 't1', spanId: 's1', sampled: true });
    });
    expect(ctx.user).toBe('alice@x.com');
    expect(ctx.attributes).toEqual({ route: '/pay', retries: 2 });
    expect(ctx.trace).toEqual({ traceId: 't1', spanId: 's1', sampled: true });
  });

  it('mutators are no-ops outside a context and never throw', () => {
    const store = createNodeRequestContextStore();
    expect(() => {
      store.setUser('x');
      store.setAttribute('k', 'v');
      store.setTrace({ traceId: 't', spanId: 's', sampled: true });
    }).not.toThrow();
    expect(store.getCurrent()).toBeUndefined();
  });

  it('isolates concurrent async contexts — each chain sees ONLY its own context', async () => {
    const store = createNodeRequestContextStore();
    const seen: Array<string | undefined> = [];
    const run = (id: string, delayMs: number) =>
      store.run({ contextId: id }, async () => {
        // Interleave: yield long enough for the other contexts' run() to start before reading back.
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        seen.push(store.getCurrent()?.contextId);
      });
    await Promise.all([run('A', 20), run('B', 5), run('C', 12)]);
    // Despite interleaving, every chain read back its OWN id (no bleed). Sorted to ignore finish order.
    expect([...seen].sort()).toEqual(['A', 'B', 'C']);
  });

  // Item 3 (r19): the app owns the context object and may replace `attributes` with anything. The
  // adapters' `http.route` write used to throw on a hostile value BEFORE the error was reported.
  describe('setAttribute on a hostile `attributes` value never throws', () => {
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
      const store = createNodeRequestContextStore(undefined, { onError: (e) => errors.push(e) });
      const ctx = { contextId: 'c1', attributes: make() } as unknown as RequestContext;
      store.run(ctx, () => {
        expect(() => store.setAttribute('http.route', '/x')).not.toThrow();
        store.setAttribute('second', 2);
      });
      expect(ctx.attributes).toEqual({ ...kept, 'http.route': '/x', second: 2 });
      expect(Object.isFrozen(ctx.attributes)).toBe(false);
      expect(errors).toEqual([]); // repaired, not dropped: nothing to tell
    });

    it('a writable attributes object is written in place (same identity)', () => {
      const attributes = { tenant: 'acme' };
      const store = createNodeRequestContextStore();
      const ctx: RequestContext = { contextId: 'c1', attributes };
      store.run(ctx, () => store.setAttribute('k', 'v'));
      expect(ctx.attributes).toBe(attributes);
      expect(attributes).toEqual({ tenant: 'acme', k: 'v' });
    });

    it('a frozen CONTEXT drops the write and tells onError exactly once per store', () => {
      const errors: unknown[] = [];
      const store = createNodeRequestContextStore(undefined, { onError: (e) => errors.push(e) });
      const ctx = Object.freeze({
        contextId: 'c1',
        attributes: Object.freeze({}),
      }) as RequestContext;
      store.run(ctx, () => {
        expect(() => store.setAttribute('a', 1)).not.toThrow();
        expect(() => store.setAttribute('b', 2)).not.toThrow();
      });
      expect(ctx.attributes).toEqual({});
      expect(errors).toHaveLength(1);
      expect(errors[0]).toBeInstanceOf(TypeError);
    });

    it('a frozen context with no sink drops silently; a throwing sink is contained', () => {
      const ctx = Object.freeze({ contextId: 'c1' }) as RequestContext;
      const silent = createNodeRequestContextStore();
      const throwing = createNodeRequestContextStore(undefined, {
        onError: () => {
          throw new Error('sink');
        },
      });
      silent.run(ctx, () => expect(() => silent.setAttribute('a', 1)).not.toThrow());
      throwing.run(ctx, () => expect(() => throwing.setAttribute('a', 1)).not.toThrow());
      expect(ctx.attributes).toBeUndefined();
    });

    it('a context whose `attributes` read throws drops the write instead of throwing', () => {
      const errors: unknown[] = [];
      const store = createNodeRequestContextStore(undefined, { onError: (e) => errors.push(e) });
      const ctx = new Proxy({ contextId: 'c1' } as RequestContext, {
        get: (target, key) => {
          if (key === 'attributes') throw new Error('read refused');
          return Reflect.get(target, key);
        },
      });
      store.run(ctx, () => expect(() => store.setAttribute('a', 1)).not.toThrow());
      expect(errors).toEqual([new Error('read refused')]);
    });

    // setUser / setTrace are NOT guarded: server-instrument guards its calls, and a frozen context's
    // setTrace throw is what cancels a transaction the context cannot carry (server-instrument.test.ts).
    it('setUser / setTrace still throw on a frozen context (their callers rely on the signal)', () => {
      const store = createNodeRequestContextStore(undefined, { onError: () => undefined });
      store.run(Object.freeze({ contextId: 'c1' }) as RequestContext, () => {
        expect(() => store.setUser('u')).toThrow(TypeError);
        expect(() => store.setTrace({ traceId: 't', spanId: 's', sampled: true })).toThrow(
          TypeError,
        );
      });
    });
  });

  // Round 22: the request context's attributes go into the manifest over the global ones, checked like them (bundle-assembler). An
  // over-long value replaced the previous request value and was then left out of the manifest, so the GLOBAL value showed through
  // under the key. The store applies the global setAttribute's rule when the value is set: refused, told once per store, the old
  // value kept.
  describe('setAttribute refuses what the manifest would leave out (round 22)', () => {
    const tooLong = 'x'.repeat(1025);

    it.each([
      ['a string of 1,025 characters', tooLong],
      ['a list whose strings add up to 1,025 characters', ['a'.repeat(512), 'b'.repeat(513)]],
      ['a value that is not an attribute value', { nested: true }],
      ['a non-finite number', Number.NaN],
    ])('refuses %s: the previous value is kept, onError told once per store', (_label, value) => {
      const errors: unknown[] = [];
      const store = createNodeRequestContextStore(undefined, { onError: (e) => errors.push(e) });
      const ctx: RequestContext = { contextId: 'c1', attributes: { plan: 'pro' } };
      store.run(ctx, () => {
        store.setAttribute('plan', value as never);
        store.setAttribute('plan', value as never);
        store.setAttribute('fresh', value as never);
      });
      expect(ctx.attributes).toEqual({ plan: 'pro' });
      expect(errors).toHaveLength(1);
      expect(String((errors[0] as Error).message)).toMatch(
        /^setAttribute: ignoring a value .*\(the attribute is left as it was\)$/,
      );
    });

    it('names the 1,024-character bound when the value is too long', () => {
      const errors: unknown[] = [];
      const store = createNodeRequestContextStore(undefined, { onError: (e) => errors.push(e) });
      store.run({ contextId: 'c1' }, () => store.setAttribute('k', tooLong));
      expect((errors[0] as Error).message).toBe(
        'setAttribute: ignoring a value longer than 1024 characters (the attribute is left as it was)',
      );
    });

    it('keeps a value of exactly 1,024 characters, and a list of them, as a COPY of the list', () => {
      const store = createNodeRequestContextStore();
      const list = ['a'.repeat(512), 'b'.repeat(512)];
      const ctx: RequestContext = { contextId: 'c1' };
      store.run(ctx, () => {
        store.setAttribute('s', 'y'.repeat(1024));
        store.setAttribute('l', list);
      });
      list.push('later');
      expect(ctx.attributes?.s).toBe('y'.repeat(1024));
      expect(ctx.attributes?.l).toEqual(['a'.repeat(512), 'b'.repeat(512)]);
    });

    it('a list set where the store installs its own map (frozen attributes) is a COPY too', () => {
      const store = createNodeRequestContextStore();
      const list = ['a'];
      const ctx: RequestContext = { contextId: 'c1', attributes: Object.freeze({ k: 'v' }) };
      store.run(ctx, () => store.setAttribute('l', list));
      list.push('later');
      expect(ctx.attributes).toEqual({ k: 'v', l: ['a'] });
    });

    it('a refused value with no sink is silent; a throwing sink is contained', () => {
      const ctx: RequestContext = { contextId: 'c1', attributes: { k: 'old' } };
      const silent = createNodeRequestContextStore();
      const throwing = createNodeRequestContextStore(undefined, {
        onError: () => {
          throw new Error('sink');
        },
      });
      silent.run(ctx, () => expect(() => silent.setAttribute('k', tooLong)).not.toThrow());
      throwing.run(ctx, () => expect(() => throwing.setAttribute('k', tooLong)).not.toThrow());
      expect(ctx.attributes).toEqual({ k: 'old' });
    });

    it('the refused-value tell and the refused-write tell are each told once', () => {
      const errors: unknown[] = [];
      const store = createNodeRequestContextStore(undefined, { onError: (e) => errors.push(e) });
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

  it('is usable as the core ContextProvider seam', () => {
    const store = createNodeRequestContextStore();
    const provider: ContextProvider = store;
    expect(provider.getCurrent()).toBeUndefined();
    expect(provider.getCurrent.call(store)).toBeUndefined();
  });

  it('enterWith binds the context for the current async execution (Fastify hook model)', () => {
    const store = createNodeRequestContextStore();
    const ctx: RequestContext = { contextId: 'e1' };
    expect(store.getCurrent()).toBeUndefined();
    store.enterWith(ctx);
    expect(store.getCurrent()).toBe(ctx);
  });

  it('isolates enterWith across separate async executions (no bleed)', async () => {
    const store = createNodeRequestContextStore();
    const seen: Array<string | undefined> = [];
    // Each branch runs in its OWN async context (a fresh setImmediate resource), like a per-request hook —
    // so enterWith in one does not leak into another despite interleaving.
    const branch = (id: string, delayMs: number) =>
      new Promise<void>((resolve) => {
        setImmediate(async () => {
          store.enterWith({ contextId: id });
          await new Promise((r) => setTimeout(r, delayMs));
          seen.push(store.getCurrent()?.contextId);
          resolve();
        });
      });
    await Promise.all([branch('A', 20), branch('B', 5), branch('C', 12)]);
    expect([...seen].sort()).toEqual(['A', 'B', 'C']);
  });
});
