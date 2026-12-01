import { context, ROOT_CONTEXT, trace } from '@opentelemetry/api';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  attachBugseeOtelProvider,
  createIdGenerator,
  loadOtelModules,
  type OtelImporters,
  type OtelTracerModules,
} from './otel-provider';

// A structural stand-in for the Bugsee SpanProcessor (attach only forwards it into createProvider).
const processor = {
  onStart() {},
  onEnd() {},
  forceFlush: async () => {},
  shutdown: async () => {},
} as never;

function fakeMods(over: Partial<OtelTracerModules> = {}): OtelTracerModules {
  return {
    setGlobalTracerProvider: vi.fn(() => true),
    createProvider: vi.fn((sps: unknown[]) => ({ provider: true, sps })),
    ...over,
  };
}

describe('attachBugseeOtelProvider', () => {
  // Only the real-peers test below touches the real global tracer provider; reset it so nothing leaks.
  afterEach(() => trace.disable());

  it('registers a provider carrying the Bugsee processor when the global slot is free', async () => {
    const mods = fakeMods();
    const outcome = await attachBugseeOtelProvider(processor, { load: async () => mods });

    expect(outcome).toBe('registered');
    expect(mods.createProvider).toHaveBeenCalledWith([processor]); // the provider carries our processor
    const built = (mods.createProvider as ReturnType<typeof vi.fn>).mock.results[0]?.value;
    expect(mods.setGlobalTracerProvider).toHaveBeenCalledWith(built); // registered globally
  });

  it('does NOT clobber an existing provider (first-wins) and surfaces guidance via onError', async () => {
    const mods = fakeMods({ setGlobalTracerProvider: vi.fn(() => false) }); // slot already taken
    const onError = vi.fn();
    const outcome = await attachBugseeOtelProvider(processor, { load: async () => mods, onError });

    expect(outcome).toBe('existing-provider');
    const err = onError.mock.calls[0]?.[0];
    expect(err).toBeInstanceOf(Error);
    // The notice IS the product surface here: it must say what happened AND name both escape hatches, or the
    // user is left with a silently trace-less Next app and no idea why.
    const message = (err as Error).message;
    expect(message).toMatch(/already registered/); // what happened
    expect(message).toMatch(/registerOTel/); // how to feed spans through their own provider
    expect(message).toMatch(/onSpanProcessor/); // where to get the processor from
  });

  it('is disabled by setupOtelProvider: false (never loads the SDK)', async () => {
    const load = vi.fn(async () => fakeMods());
    const outcome = await attachBugseeOtelProvider(processor, { setupOtelProvider: false, load });

    expect(outcome).toBe('disabled');
    expect(load).not.toHaveBeenCalled();
  });

  // `=== false` meant `'false'`, `0` and `null` kept the zero-config global provider ON. It installs a
  // process-wide provider and consumes every span, so an invalid value is OFF and reported.
  it.each([
    ['false', '"false"'],
    [0, '0'],
    [null, 'null'],
    ['', '""'],
    ['true', '"true"'],
    [1, '1'],
    [{}, '[object Object]'],
  ])('an invalid setupOtelProvider %j is OFF (never loads the SDK) and is reported', async (value, text) => {
    const load = vi.fn(async () => fakeMods());
    const onError = vi.fn();
    const outcome = await attachBugseeOtelProvider(processor, {
      setupOtelProvider: value as never,
      load,
      onError,
    });
    expect(outcome).toBe('disabled');
    expect(load).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
    const message = (onError.mock.calls[0]?.[0] as Error).message;
    expect(message).toContain('setupOtelProvider');
    expect(message).toContain('OFF');
    expect(message).toContain(`got ${text}`);
  });

  it.each([
    [undefined],
    [true],
  ])('setupOtelProvider %j sets the provider up and reports nothing', async (value) => {
    const mods = fakeMods();
    const onError = vi.fn();
    const outcome = await attachBugseeOtelProvider(processor, {
      ...(value === undefined ? {} : { setupOtelProvider: value }),
      load: async () => mods,
      onError,
    });
    expect(outcome).toBe('registered');
    expect(onError).not.toHaveBeenCalled();
  });

  it('an explicit false is silent', async () => {
    const onError = vi.fn();
    expect(await attachBugseeOtelProvider(processor, { setupOtelProvider: false, onError })).toBe(
      'disabled',
    );
    expect(onError).not.toHaveBeenCalled();
  });

  it('a rethrowing onError cannot make the invalid-value warning throw or reject', async () => {
    const onError = vi.fn(() => {
      throw new Error('the host sink rethrows');
    });
    await expect(
      attachBugseeOtelProvider(processor, { setupOtelProvider: 'no' as never, onError }),
    ).resolves.toBe('disabled');
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('skips gracefully when the optional OTel SDK is not installed', async () => {
    const outcome = await attachBugseeOtelProvider(processor, { load: async () => undefined });
    expect(outcome).toBe('unavailable');
  });

  it('skips gracefully (and reports) when loading the SDK throws', async () => {
    const onError = vi.fn();
    const outcome = await attachBugseeOtelProvider(processor, {
      load: async () => {
        throw new Error('module resolution failed');
      },
      onError,
    });
    expect(outcome).toBe('unavailable');
    expect(onError).toHaveBeenCalled();
  });

  it('never throws — a provider construction error yields "error" + onError', async () => {
    const mods = fakeMods({
      createProvider: vi.fn(() => {
        throw new Error('bad provider');
      }),
    });
    const onError = vi.fn();
    const outcome = await attachBugseeOtelProvider(processor, { load: async () => mods, onError });

    expect(outcome).toBe('error');
    expect(onError).toHaveBeenCalled();
    expect(mods.setGlobalTracerProvider).not.toHaveBeenCalled(); // never reached the global registration
  });

  it('uses the real optional OTel peers when no load seam is injected (defaultLoad → real provider)', async () => {
    // @opentelemetry/api + @opentelemetry/sdk-trace-base are installed (dev), so defaultLoad resolves them
    // and registers a real BasicTracerProvider on the free global slot. afterEach's trace.disable() resets it.
    const outcome = await attachBugseeOtelProvider(processor);
    expect(outcome).toBe('registered');
  });

  // The outcome alone proves nothing about the ZERO-CONFIG PROMISE: "Next emits its built-in spans and
  // Bugsee consumes them, with no user OTel setup". `defaultLoad` is the only code path that wires the real
  // peers, so it is the only place that can get that wiring wrong — a provider built without our processor,
  // or a `createProvider` that yields nothing, still returns 'registered'. Drive a real span through the
  // GLOBAL tracer (what Next.js itself uses) and assert it lands on the Bugsee processor.
  it('makes the REAL global tracer deliver spans to the Bugsee processor (zero-config end to end)', async () => {
    const onEnd = vi.fn<(span: { name: string }) => void>();
    const realProcessor = {
      onStart() {},
      onEnd,
      forceFlush: async () => {},
      shutdown: async () => {},
    } as never;

    expect(await attachBugseeOtelProvider(realProcessor)).toBe('registered');

    // `trace.getTracer` resolves through the global provider we just installed — exactly how Next's own
    // instrumentation emits its spans.
    trace.getTracer('next.js').startSpan('next-span').end();

    expect(onEnd).toHaveBeenCalledTimes(1);
    expect(onEnd.mock.calls[0]?.[0]?.name).toBe('next-span');
  });

  // `attachBugseeOtelProvider` is fired FIRE-AND-FORGET (`void attach(...)`) by registerServer, so a throw
  // here is an unhandled rejection in the user's server — not a caught error. `onError` is optional, and
  // every defensive path must survive its absence.
  describe('never throws when no onError sink is provided', () => {
    it('load rejecting → "unavailable"', async () => {
      await expect(
        attachBugseeOtelProvider(processor, {
          load: async () => {
            throw new Error('module resolution failed');
          },
        }),
      ).resolves.toBe('unavailable');
    });

    it('slot already taken → "existing-provider" (the guidance notice has nowhere to go)', async () => {
      const mods = fakeMods({ setGlobalTracerProvider: vi.fn(() => false) });
      await expect(attachBugseeOtelProvider(processor, { load: async () => mods })).resolves.toBe(
        'existing-provider',
      );
    });

    it('provider construction throwing → "error"', async () => {
      const mods = fakeMods({
        createProvider: vi.fn(() => {
          throw new Error('bad provider');
        }),
      });
      await expect(attachBugseeOtelProvider(processor, { load: async () => mods })).resolves.toBe(
        'error',
      );
    });
  });
});

// OpenTelemetry JS 3.0 removed `@opentelemetry/sdk-trace-base` (and renamed `BasicTracerProvider` to
// `TracerProvider` in its replacement `@opentelemetry/sdk-trace`). Without a fallback the zero-config
// provider silently stays 'unavailable' for every OTel 3 install (issue #94).
describe('loadOtelModules (which OTel SDK package provides the provider)', () => {
  const absent = () => Promise.reject(new Error('Cannot find module'));
  const ctor = (tag: string) =>
    class {
      readonly tag = tag;
      constructor(readonly options: { spanProcessors: unknown[]; idGenerator?: unknown }) {}
    };
  const api = () => Promise.resolve({ trace: { setGlobalTracerProvider: vi.fn(() => true) } });

  const importers = (over: Partial<OtelImporters>): OtelImporters => ({
    api,
    sdkTraceBase: absent,
    sdkTrace: absent,
    ...over,
  });

  it('builds a BasicTracerProvider from sdk-trace-base (OTel 1.x/2.x)', async () => {
    const mods = await loadOtelModules(
      importers({ sdkTraceBase: () => Promise.resolve({ BasicTracerProvider: ctor('base') }) }),
    );
    expect(mods?.createProvider([processor])).toMatchObject({
      tag: 'base',
      options: { spanProcessors: [processor] },
    });
  });

  it('hands the provider a prerender-safe idGenerator (not the SDK default Math.random one)', async () => {
    const mods = await loadOtelModules(
      importers({ sdkTraceBase: () => Promise.resolve({ BasicTracerProvider: ctor('base') }) }),
    );
    const built = mods?.createProvider([processor]) as { options: { idGenerator: any } };
    expect(built.options.idGenerator.generateTraceId()).toMatch(/^[0-9a-f]{32}$/);
    expect(built.options.idGenerator.generateSpanId()).toMatch(/^[0-9a-f]{16}$/);
  });

  it('falls back to a TracerProvider from sdk-trace when sdk-trace-base is not installed (OTel 3.x)', async () => {
    const mods = await loadOtelModules(
      importers({ sdkTrace: () => Promise.resolve({ TracerProvider: ctor('v3') }) }),
    );
    expect(mods?.createProvider([processor])).toMatchObject({
      tag: 'v3',
      options: { spanProcessors: [processor] },
    });
  });

  it('prefers sdk-trace-base when both are installed (existing 1.x/2.x behaviour is unchanged)', async () => {
    const mods = await loadOtelModules(
      importers({
        sdkTraceBase: () => Promise.resolve({ BasicTracerProvider: ctor('base') }),
        sdkTrace: () => Promise.resolve({ TracerProvider: ctor('v3') }),
      }),
    );
    expect(mods?.createProvider([processor])).toMatchObject({ tag: 'base' });
  });

  it('falls back when sdk-trace-base resolves but does not export a provider class', async () => {
    const mods = await loadOtelModules(
      importers({
        sdkTraceBase: () => Promise.resolve({}),
        sdkTrace: () => Promise.resolve({ TracerProvider: ctor('v3') }),
      }),
    );
    expect(mods?.createProvider([processor])).toMatchObject({ tag: 'v3' });
  });

  it('delegates global registration to @opentelemetry/api', async () => {
    const setGlobal = vi.fn(() => true);
    const mods = await loadOtelModules(
      importers({
        api: () => Promise.resolve({ trace: { setGlobalTracerProvider: setGlobal } }),
        sdkTrace: () => Promise.resolve({ TracerProvider: ctor('v3') }),
      }),
    );
    const provider = { p: 1 };
    expect(mods?.setGlobalTracerProvider(provider)).toBe(true);
    expect(setGlobal).toHaveBeenCalledWith(provider);
  });

  it('is undefined (unavailable) when no SDK package is installed', async () => {
    expect(await loadOtelModules(importers({}))).toBeUndefined();
  });

  it('is undefined when @opentelemetry/api is not installed', async () => {
    expect(
      await loadOtelModules(
        importers({ api: absent, sdkTrace: () => Promise.resolve({ TracerProvider: ctor('v3') }) }),
      ),
    ).toBeUndefined();
  });

  it('is undefined when the SDK module exports no provider class at all', async () => {
    expect(
      await loadOtelModules(
        importers({ sdkTraceBase: () => Promise.resolve({}), sdkTrace: () => Promise.resolve({}) }),
      ),
    ).toBeUndefined();
  });
});

describe('createIdGenerator (prerender-safe ids, #259)', () => {
  const HEX32 = /^[0-9a-f]{32}$/;
  const HEX16 = /^[0-9a-f]{16}$/;

  it('emits 32-hex trace ids and 16-hex span ids', () => {
    const gen = createIdGenerator([1, 2, 3, 4]);
    expect(gen.generateTraceId()).toMatch(HEX32);
    expect(gen.generateSpanId()).toMatch(HEX16);
  });

  it('matches the reference xoshiro128** stream (seed 1,2,3,4 -> 11520, 0, 5927040, 70819200)', () => {
    const gen = createIdGenerator([1, 2, 3, 4]);
    expect(gen.generateTraceId()).toBe('00002d0000000000005a708004389d80');
  });

  it('is deterministic for a seed and advances on every call', () => {
    const a = createIdGenerator([11, 22, 33, 44]);
    const b = createIdGenerator([11, 22, 33, 44]);
    const first = [a.generateTraceId(), a.generateSpanId(), a.generateSpanId()];
    expect([b.generateTraceId(), b.generateSpanId(), b.generateSpanId()]).toEqual(first);
    expect(new Set(first).size).toBe(3);
    expect(createIdGenerator([11, 22, 33, 45]).generateTraceId()).not.toBe(first[0]);
  });

  it('never yields an all-zero (invalid) id, even from an all-zero seed', () => {
    const gen = createIdGenerator([0, 0, 0, 0]);
    const ids = new Set<string>();
    for (let i = 0; i < 50; i++) {
      expect(gen.generateTraceId()).not.toBe('0'.repeat(32));
      ids.add(gen.generateSpanId());
      expect(ids).not.toContain('0'.repeat(16));
    }
    expect(ids.size).toBe(50); // the state guard keeps the PRNG advancing (not a stuck all-zero stream)
  });

  it('repairs an all-zero draw (invalid per W3C) by forcing the last digit to 1', () => {
    // xoshiro128** emits 0 whenever s1 is 0; seed [a,0,a,b] keeps s1 at 0 across two steps -> a zero span id.
    const gen = createIdGenerator([7, 0, 7, 9]);
    expect(gen.generateSpanId()).toBe('0000000000000001');
  });

  it('produces no collisions over many ids', () => {
    const gen = createIdGenerator();
    const ids = new Set<string>();
    for (let i = 0; i < 2000; i++) ids.add(gen.generateSpanId());
    expect(ids.size).toBe(2000);
  });

  it('draws entropy once at construction and NEVER from Math.random / crypto while generating (Next prerender flags them)', () => {
    const gen = createIdGenerator();
    const rnd = vi.spyOn(Math, 'random');
    const rv = vi.spyOn(globalThis.crypto, 'getRandomValues');
    const uuid = vi.spyOn(globalThis.crypto, 'randomUUID');
    try {
      for (let i = 0; i < 20; i++) {
        gen.generateTraceId();
        gen.generateSpanId();
      }
      expect(rnd).not.toHaveBeenCalled();
      expect(rv).not.toHaveBeenCalled();
      expect(uuid).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('seeds from crypto.getRandomValues by default (two generators differ)', () => {
    const rv = vi.spyOn(globalThis.crypto, 'getRandomValues');
    const rnd = vi.spyOn(Math, 'random');
    try {
      expect(createIdGenerator().generateTraceId()).not.toBe(createIdGenerator().generateTraceId());
      expect(rv).toHaveBeenCalledTimes(2);
      expect(rnd).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('falls back to Math.random for the seed when Web Crypto is absent', () => {
    vi.stubGlobal('crypto', undefined);
    const rnd = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    try {
      expect(createIdGenerator().generateTraceId()).toMatch(HEX32);
      expect(rnd).toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });
});

describe('snapshot-scoped span start (Next cacheComponents Date.now flag, #259)', () => {
  const absent = () => Promise.reject(new Error('Cannot find module'));
  // A recording tracer + a provider with an extra method, to observe what the wrapper does around them.
  const log: string[] = [];
  let inSnapshot = false;
  let current = ROOT_CONTEXT;
  const setCurrent = (next: typeof ROOT_CONTEXT) => {
    const prev = current;
    current = next;
    return prev;
  };
  const snapshot = <R>(fn: () => R): R => {
    log.push('snapshot:enter');
    inSnapshot = true;
    const outside = setCurrent(ROOT_CONTEXT); // a real snapshot restores the EMPTY registration-time stores
    try {
      return fn();
    } finally {
      setCurrent(outside);
      inSnapshot = false;
      log.push('snapshot:exit');
    }
  };
  class FakeProvider {
    readonly tag = 'p';
    readonly #secret = 'private-slot';
    getTracer(name: string) {
      return {
        name,
        marker: 'kept',
        startSpan: vi.fn((n: string, opts?: unknown, ctx?: unknown) => ({
          n,
          opts,
          ctx,
          startedInSnapshot: inSnapshot,
        })),
        startActiveSpan: vi.fn(() => 'unused'),
      };
    }
    ping() {
      return this.#secret; // a #private read throws unless the method runs on the REAL provider, not the proxy
    }
  }
  const build = async (captureSnapshot?: OtelImporters['captureSnapshot']) => {
    const mods = await loadOtelModules({
      api: () => Promise.resolve({ trace, context } as never),
      sdkTraceBase: () => Promise.resolve({ BasicTracerProvider: FakeProvider as never }),
      sdkTrace: absent,
      ...(captureSnapshot !== undefined ? { captureSnapshot } : {}),
    });
    return mods!.createProvider([processor]) as FakeProvider;
  };
  const wrapped = () => build(() => Promise.resolve(snapshot));

  // A minimal synchronous context manager (the API default is a no-op that never propagates).
  beforeEach(() => {
    current = ROOT_CONTEXT;
    context.setGlobalContextManager({
      active: () => current,
      with: (ctx: never, fn: (...a: never[]) => unknown, thisArg: unknown, ...args: never[]) => {
        const prev = current;
        current = ctx;
        try {
          return fn.apply(thisArg, args);
        } finally {
          current = prev;
        }
      },
      bind: (_ctx: never, target: unknown) => target,
      enable() {
        return this;
      },
      disable() {
        return this;
      },
    } as never);
  });

  afterEach(() => {
    log.length = 0;
    inSnapshot = false;
    trace.disable();
    context.disable();
  });

  it('starts spans INSIDE the snapshot, with the parent context read outside it and passed explicitly', async () => {
    const tracer = (await wrapped()).getTracer('t') as any;
    const parent = context.active().setValue(Symbol.for('k'), 1);
    const span = context.with(parent, () => tracer.startSpan('s', { kind: 1 }));
    expect(span.startedInSnapshot).toBe(true);
    expect(span.n).toBe('s');
    expect(span.opts).toEqual({ kind: 1 });
    expect(span.ctx).toBe(parent); // the ambient (outside-snapshot) context, not a lost one
  });

  it('honours an explicit parent context', async () => {
    const tracer = (await wrapped()).getTracer('t') as any;
    const explicit = context.active().setValue(Symbol.for('e'), 1);
    expect(tracer.startSpan('s', undefined, explicit).ctx).toBe(explicit);
  });

  it('startActiveSpan(name, fn): span starts in the snapshot, fn runs OUTSIDE it with the span active', async () => {
    const tracer = (await wrapped()).getTracer('t') as any;
    let seen: { span: unknown; inSnap: boolean; active: unknown } | undefined;
    const result = tracer.startActiveSpan('s', (span: unknown) => {
      seen = { span, inSnap: inSnapshot, active: trace.getSpan(context.active()) };
      return 'ret';
    });
    expect(result).toBe('ret');
    expect((seen!.span as any).startedInSnapshot).toBe(true);
    expect((seen!.span as any).opts).toBeUndefined(); // (name, fn): the callback is NOT mistaken for options
    expect(seen!.inSnap).toBe(false);
    expect(seen!.active).toBe(seen!.span);
    expect(log).toEqual(['snapshot:enter', 'snapshot:exit']);
  });

  it('startActiveSpan(name, options, fn) and (name, options, ctx, fn) forward options and parent', async () => {
    const tracer = (await wrapped()).getTracer('t') as any;
    const parent = context.active().setValue(Symbol.for('p'), 1);
    const two = tracer.startActiveSpan('a', { kind: 2 }, (s: any) => s);
    expect(two.opts).toEqual({ kind: 2 });
    const three = tracer.startActiveSpan('b', { kind: 3 }, parent, (s: any) => s);
    expect(three.opts).toEqual({ kind: 3 });
    expect(three.ctx).toBe(parent);
    const sym = Symbol.for('p');
    let seenValue: unknown;
    tracer.startActiveSpan('c', {}, parent, () => {
      seenValue = context.active().getValue(sym); // the EXPLICIT parent (plus span) is what the callback runs under
    });
    expect(seenValue).toBe(1);
    expect(trace.getSpan(context.active())).toBeUndefined(); // nothing leaks after fn returns
  });

  it('mirrors the SDK overloads: name alone is a no-op, a 4th argument is the callback', async () => {
    const tracer = (await wrapped()).getTracer('t') as any;
    expect(tracer.startActiveSpan('only')).toBeUndefined();
    expect(log).toEqual([]); // no span was started
    const fn = vi.fn((s: unknown) => s);
    tracer.startActiveSpan('a', {}, context.active(), fn, 'extra');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('keeps the SDK tracer identity: repeated lookups return the same wrapper (Next calls getTracer per span)', async () => {
    // A real SDK provider caches per name; model that so the wrapper's memoisation is observable.
    const cache = new Map<string, unknown>();
    class CachingProvider extends FakeProvider {
      override getTracer(name: string) {
        if (!cache.has(name)) cache.set(name, super.getTracer(name));
        return cache.get(name) as ReturnType<FakeProvider['getTracer']>;
      }
    }
    const mods = await loadOtelModules({
      api: () => Promise.resolve({ trace, context } as never),
      sdkTraceBase: () => Promise.resolve({ BasicTracerProvider: CachingProvider as never }),
      sdkTrace: absent,
      captureSnapshot: () => Promise.resolve(snapshot),
    });
    const provider = mods!.createProvider([processor]) as CachingProvider;
    expect(provider.getTracer('a')).toBe(provider.getTracer('a'));
    expect(provider.getTracer('a')).not.toBe(provider.getTracer('b'));
    expect(provider.ping).toBe(provider.ping); // bound methods are stable too
  });

  it('passes every other tracer/provider member through untouched', async () => {
    const provider = await wrapped();
    expect(provider.tag).toBe('p');
    expect(provider.ping()).toBe('private-slot');
    expect((provider.getTracer('named') as any).name).toBe('named');
    expect((provider.getTracer('t') as any).marker).toBe('kept');
  });

  it.each([
    ['no snapshot capture is offered', undefined],
    ['the capture resolves nothing', () => Promise.resolve(undefined)],
    ['the capture rejects', () => Promise.reject(new Error('no async_hooks'))],
  ])('leaves the provider unwrapped when %s', async (_label, capture) => {
    const provider = await build(capture as OtelImporters['captureSnapshot']);
    const span = (provider.getTracer('t') as any).startSpan('s');
    expect(span.startedInSnapshot).toBe(false);
    expect(log).toEqual([]);
  });

  it.each([
    [
      'no context',
      { trace: { setGlobalTracerProvider: (): boolean => true, setSpan: () => ({}) } },
    ],
    [
      'no trace.setSpan',
      {
        trace: { setGlobalTracerProvider: (): boolean => true },
        context: { active: () => ({}), with: () => 0 },
      },
    ],
  ])('leaves the provider unwrapped when the api exposes %s', async (_label, fakeApi) => {
    const mods = await loadOtelModules({
      api: () => Promise.resolve(fakeApi as never),
      sdkTraceBase: () => Promise.resolve({ BasicTracerProvider: FakeProvider as never }),
      sdkTrace: absent,
      captureSnapshot: () => Promise.resolve(snapshot),
    });
    const span = ((mods!.createProvider([]) as FakeProvider).getTracer('t') as any).startSpan('s');
    expect(span.startedInSnapshot).toBe(false);
  });
});

describe('attachBugseeOtelProvider default loading on an OTel 3 install (sdk-trace-base removed)', () => {
  afterEach(() => {
    vi.doUnmock('@opentelemetry/sdk-trace-base');
    vi.doUnmock('@opentelemetry/sdk-trace');
    vi.resetModules();
    trace.disable();
  });

  it('registers a TracerProvider from sdk-trace through the real default loader', async () => {
    vi.resetModules();
    vi.doMock('@opentelemetry/sdk-trace-base', () => {
      throw new Error('Cannot find module @opentelemetry/sdk-trace-base');
    });
    const built: unknown[][] = [];
    vi.doMock('@opentelemetry/sdk-trace', () => ({
      TracerProvider: class {
        // Only the registration plumbing is under test here; the API calls are made on a global provider.
        constructor(options: { spanProcessors: unknown[] }) {
          built.push(options.spanProcessors);
        }
        getTracer() {
          return trace.getTracer('noop');
        }
      },
    }));
    const fresh = await import('./otel-provider');

    expect(await fresh.attachBugseeOtelProvider(processor)).toBe('registered');
    expect(built).toEqual([[processor]]);
  });

  it('the DEFAULT loader captures a real AsyncLocalStorage snapshot: spans start with request stores empty', async () => {
    const { AsyncLocalStorage } = await import('node:async_hooks');
    const als = new AsyncLocalStorage<string>();
    const seen: Array<string | undefined> = [];
    vi.resetModules();
    vi.doMock('@opentelemetry/sdk-trace-base', () => ({
      BasicTracerProvider: class {
        getTracer() {
          return {
            startSpan: () => {
              seen.push(als.getStore());
              return {};
            },
          };
        }
      },
    }));
    const fresh = await import('./otel-provider');
    expect(await fresh.attachBugseeOtelProvider(processor)).toBe('registered'); // registered OUTSIDE any als.run

    als.run('request', () => {
      expect(als.getStore()).toBe('request');
      trace.getTracer('next.js').startSpan('GET /x');
    });
    expect(seen).toEqual([undefined]); // the span was created in the registration-time (empty) snapshot
  });

  it('reports unavailable when neither SDK package can be imported', async () => {
    vi.resetModules();
    vi.doMock('@opentelemetry/sdk-trace-base', () => {
      throw new Error('absent');
    });
    vi.doMock('@opentelemetry/sdk-trace', () => {
      throw new Error('absent');
    });
    const fresh = await import('./otel-provider');

    expect(await fresh.attachBugseeOtelProvider(processor)).toBe('unavailable');
  });
});
