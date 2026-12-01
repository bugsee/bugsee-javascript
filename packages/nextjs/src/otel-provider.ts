// @bugsee/nextjs — zero-config OpenTelemetry provider self-registration (N1b-2).
//
// N1b-1 already exposes the Bugsee SpanProcessor for coexistence (pass it to `@vercel/otel`'s
// `registerOTel({ spanProcessors })`). N1b-2 adds the TRULY zero-config path: when NO OTel provider is
// registered, stand up our own with the Bugsee processor so Next.js emits its built-in spans and we
// consume them — no user OTel setup at all (the differentiator; beats Sentry's manual opt-in).
//
// Competitor-grounded mechanism: the OTel global tracer-provider slot is single-owner /
// FIRST-WINS (`setGlobalTracerProvider` returns `false` if one exists) and `getTracerProvider()` hands
// back a Proxy with no `addSpanProcessor` — so we register ONLY when the slot is free and NEVER clobber a
// pre-existing `@vercel/otel`. Mirrors @vercel/otel's own choice of `BasicTracerProvider` (`TracerProvider` on
// OTel JS 3, which removed sdk-trace-base). The OTel SDK is
// an OPTIONAL peer (install-lean, matching @bugsee/opentelemetry) — lazy-imported and skipped if absent.
//
// SERVER-only (node OTel SDK) → reached only from `./server`; never the portable `.` graph.
import type { BugseeSpanProcessor } from '@bugsee/bugsee/node';
import { describeValue, reportGuarded, resolveFailClosedBoolean } from '@bugsee/core';

/** The minimal OTel surface we use — resolved from the optional peers by {@link defaultLoad}, or injected. */
export interface OtelTracerModules {
  /** `@opentelemetry/api` `trace.setGlobalTracerProvider` — returns `false` if a provider already exists. */
  setGlobalTracerProvider(provider: unknown): boolean;
  /** Build a concrete provider (`sdk-trace-base`'s `BasicTracerProvider` on OTel 1.x/2.x, `sdk-trace`'s `TracerProvider` on 3.x) with our processors. */
  createProvider(spanProcessors: unknown[]): unknown;
}

/** Outcome of the self-registration (returned for tests / diagnostics). */
export type OtelProviderOutcome =
  | 'registered' // became the global provider → Next emits + Bugsee consumes (zero-config tracing)
  | 'existing-provider' // a provider was already registered (first-wins) → left it untouched
  | 'unavailable' // the optional OTel SDK peers are not installed → skipped
  | 'disabled' // `setupOtelProvider: false`
  | 'error'; // provider construction / registration threw

export interface AttachOtelProviderOptions {
  /** Turn OFF Bugsee's zero-config provider self-registration (e.g. you run your own OTel). Default on; an INVALID value (not a boolean) is OFF and reported. */
  setupOtelProvider?: boolean;
  /** Diagnostic sink for the coexistence notice + any failure. */
  onError?: (error: unknown) => void;
  /** Test/advanced seam: resolve the OTel modules. Default dynamic-imports the optional peers. */
  load?: () => Promise<OtelTracerModules | undefined>;
}

/** The OTel `IdGenerator` shape (structural; the SDK is an optional peer so its type is not imported). */
export interface OtelIdGenerator {
  generateTraceId(): string;
  generateSpanId(): string;
}

/** Read four 32-bit seed words once, at construction. Web Crypto when present, `Math.random` otherwise. */
function drawSeed(): [number, number, number, number] {
  const words = new Uint32Array(4);
  const webCrypto = (
    globalThis as unknown as { crypto?: { getRandomValues?(a: Uint32Array): unknown } }
  ).crypto;
  if (webCrypto?.getRandomValues) webCrypto.getRandomValues(words);
  else for (let i = 0; i < 4; i++) words[i] = Math.floor(Math.random() * 0x1_0000_0000);
  return [words[0]!, words[1]!, words[2]!, words[3]!];
}

/**
 * An OTel id generator that is SAFE during Next.js `cacheComponents` prerendering (#259). The SDK default
 * (`RandomIdGenerator`) calls `Math.random()` per id, which Next flags ("unstable value ... while prerendering") on
 * every dynamic page. This one draws entropy ONCE when built (from `register()`, outside any render) and then
 * runs a xoshiro128** PRNG, so generating an id touches neither `Math.random` nor `crypto` and is never flagged.
 * Trace/span ids need uniqueness, not cryptographic strength (the SDK default is `Math.random` too).
 */
export function createIdGenerator(seed: readonly number[] = drawSeed()): OtelIdGenerator {
  let s0 = seed[0]! >>> 0;
  let s1 = seed[1]! >>> 0;
  let s2 = seed[2]! >>> 0;
  let s3 = seed[3]! >>> 0;
  // xoshiro128** must never sit in the all-zero state (it would emit zeros forever).
  if ((s0 | s1 | s2 | s3) === 0) s0 = 0x9e3779b9;
  const next = (): number => {
    const result = Math.imul(rotl(Math.imul(s1, 5), 7), 9) >>> 0;
    const t = s1 << 9;
    s2 ^= s0;
    s3 ^= s1;
    s1 ^= s2;
    s0 ^= s3;
    s2 ^= t;
    s3 = rotl(s3, 11);
    return result;
  };
  const hex = (words: number): string => {
    let out = '';
    for (let i = 0; i < words; i++) out += next().toString(16).padStart(8, '0');
    // W3C trace-context: an all-zero id is invalid (the SDK default forces the last digit to 1 the same way)
    return /^0+$/.test(out) ? `${out.slice(0, -1)}1` : out;
  };
  return { generateTraceId: () => hex(4), generateSpanId: () => hex(2) };
}

function rotl(x: number, k: number): number {
  return (x << k) | (x >>> (32 - k));
}

/** A provider class: `BasicTracerProvider` (sdk-trace-base 1.x/2.x) or `TracerProvider` (sdk-trace 2.9+, the only SDK package on 3.x). */
type ProviderCtor = new (options: {
  spanProcessors: unknown[];
  idGenerator?: OtelIdGenerator;
}) => unknown;

/** The module loaders {@link loadOtelModules} uses — injectable so every install shape is testable. */
export interface OtelImporters {
  api(): Promise<{
    trace: {
      setGlobalTracerProvider(provider: never): boolean;
      setSpan?(ctx: never, span: never): unknown;
    };
    context?: {
      active(): unknown;
      with(ctx: never, fn: never, thisArg?: never, ...args: never[]): unknown;
    };
  }>;
  /**
   * `AsyncLocalStorage.snapshot()` — captured when the provider is built (from `register()`, outside any request) so
   * span creation can run with every async store EMPTY, as it was then. Optional: absent → spans start in place.
   */
  captureSnapshot?(): Promise<(<R>(fn: () => R) => R) | undefined>;
  /** OTel JS 1.x/2.x. */
  sdkTraceBase(): Promise<{ BasicTracerProvider?: ProviderCtor }>;
  /** OTel JS 2.9+ and 3.x (3.x removed `sdk-trace-base` and renamed `BasicTracerProvider` to `TracerProvider`). */
  sdkTrace(): Promise<{ TracerProvider?: ProviderCtor }>;
}

type Fn = (...args: never[]) => unknown;
interface MinimalApi {
  trace: { setSpan(ctx: never, span: never): unknown };
  context: {
    active(): unknown;
    with(ctx: never, fn: never, thisArg?: never, ...args: never[]): unknown;
  };
}
interface MinimalTracer {
  startSpan(name: string, options?: unknown, ctx?: unknown): unknown;
  startActiveSpan(name: string, ...rest: unknown[]): unknown;
}

/**
 * Wrap a provider so every span STARTS inside `snapshot` — the async-store state captured at registration, before
 * any request. The SDK `Span` constructor reads `Date.now()`, which Next.js `cacheComponents` flags ("unstable
 * value ... while prerendering") whenever it runs inside a prerender work unit (#259). Next keys that check on an
 * `AsyncLocalStorage` store, so starting the span in the empty registration-time snapshot makes it invisible to
 * the check, while the span itself is unchanged. The active OTel context is read OUTSIDE the snapshot and passed
 * explicitly (parenting is preserved), and `startActiveSpan`'s callback runs OUTSIDE it (user/Next code keeps its
 * own stores). The snapshot is only EMPTY if the provider is built outside a request, which `register()` guarantees
 * (a lazy first launch from inside a handler would pin that request's stores). Everything else (processors, `forceFlush`, `shutdown`, ...) is the provider's own.
 */
function wrapProvider(provider: object, api: MinimalApi, snapshot: <R>(fn: () => R) => R): object {
  // The SDK caches tracers per (name, version, schemaUrl); keep that identity (Next calls getTracer per span).
  const wrapped = new WeakMap<MinimalTracer, MinimalTracer>();
  const bound = new WeakMap<Fn, Fn>();
  const wrapTracer = (tracer: MinimalTracer): MinimalTracer => {
    const cached = wrapped.get(tracer);
    if (cached !== undefined) return cached;
    const startSpan = (name: string, options?: unknown, ctx?: unknown): unknown => {
      const parent = ctx ?? api.context.active();
      return snapshot(() => tracer.startSpan(name, options, parent));
    };
    const proxy = new Proxy(tracer, {
      get(target, prop) {
        if (prop === 'startSpan') return startSpan;
        if (prop === 'startActiveSpan') {
          return (name: string, ...rest: unknown[]): unknown => {
            // Mirror the SDK's own overloads: (name, fn) | (name, opts, fn) | (name, opts, ctx, fn); name alone is a no-op.
            if (rest.length < 1) return undefined;
            const fn = (rest.length >= 3 ? rest[2] : rest[rest.length - 1]) as Fn;
            const options = rest.length > 1 ? rest[0] : undefined;
            const ctx = rest.length > 2 ? rest[1] : undefined;
            const parent = ctx ?? api.context.active();
            const span = startSpan(name, options, parent);
            return api.context.with(
              api.trace.setSpan(parent as never, span as never) as never,
              fn as never,
              undefined,
              span as never,
            );
          };
        }
        return Reflect.get(target, prop, target) as unknown;
      },
    });
    wrapped.set(tracer, proxy);
    return proxy;
  };
  return new Proxy(provider, {
    get(target, prop) {
      if (prop === 'getTracer') {
        return (...args: unknown[]): unknown =>
          wrapTracer(
            (target as { getTracer: Fn }).getTracer(...(args as never[])) as MinimalTracer,
          );
      }
      // receiver = target: a getter backed by a #private field must run on the REAL provider, not the proxy
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value !== 'function') return value;
      let fn = bound.get(value as Fn);
      if (fn === undefined) {
        fn = (value as Fn).bind(target);
        bound.set(value as Fn, fn);
      }
      return fn;
    },
  });
}

/**
 * Resolve the OTel modules from whichever optional SDK package is installed: `sdk-trace-base` first (OTel
 * 1.x/2.x, unchanged behaviour), then `sdk-trace` (2.9+ and 3.x). `undefined` when `@opentelemetry/api` or every
 * SDK package is absent.
 */
export async function loadOtelModules(
  imports: OtelImporters,
): Promise<OtelTracerModules | undefined> {
  try {
    const api = await imports.api();
    let Provider: ProviderCtor | undefined;
    try {
      Provider = (await imports.sdkTraceBase()).BasicTracerProvider;
    } catch {
      // not installed (OTel 3 removed it) — try its replacement
    }
    if (Provider === undefined) {
      try {
        Provider = (await imports.sdkTrace()).TracerProvider;
      } catch {
        // not installed either
      }
    }
    if (Provider === undefined) return undefined;
    const ProviderClass = Provider;
    const snapshot = await imports.captureSnapshot?.().catch(() => undefined);
    return {
      setGlobalTracerProvider: (provider) => api.trace.setGlobalTracerProvider(provider as never),
      createProvider: (spanProcessors) => {
        const provider = new ProviderClass({
          spanProcessors,
          idGenerator: createIdGenerator(),
        }) as object;
        return snapshot === undefined ||
          api.context === undefined ||
          api.trace.setSpan === undefined
          ? provider
          : wrapProvider(provider, api as MinimalApi, snapshot);
      },
    };
  } catch {
    return undefined; // peers absent → the coexistence path (onSpanProcessor) still stands
  }
}

/** Dynamic-import the OPTIONAL OTel peers; returns `undefined` when they are not installed. */
function defaultLoad(): Promise<OtelTracerModules | undefined> {
  return loadOtelModules({
    api: () => import('@opentelemetry/api'),
    sdkTraceBase: () => import('@opentelemetry/sdk-trace-base') as never,
    sdkTrace: () => import('@opentelemetry/sdk-trace') as never,
    captureSnapshot: async () => (await import('node:async_hooks')).AsyncLocalStorage.snapshot(),
  });
}

/**
 * Zero-config self-register an OTel provider carrying `processor`, but ONLY when the global slot is free.
 * Fully defensive — never throws; returns the {@link OtelProviderOutcome}. Fired (fire-and-forget) by
 * `registerServer`; also exported for advanced/manual use.
 */
export async function attachBugseeOtelProvider(
  processor: BugseeSpanProcessor,
  options: AttachOtelProviderOptions = {},
): Promise<OtelProviderOutcome> {
  // Zero-config OTel installs a process-wide provider that consumes every span, so only boolean `true` (or absent)
  // sets it up: `'false'`, `0`, `null`, `1` are OFF and reported, never read as "on".
  if (!resolveFailClosedBoolean(options.setupOtelProvider, true)) {
    if (options.setupOtelProvider !== false) {
      reportGuarded(
        options.onError,
        new Error(
          `Bugsee: setupOtelProvider must be a boolean (got ${describeValue(options.setupOtelProvider)}); the zero-config OpenTelemetry provider stays OFF`,
        ),
      );
    }
    return 'disabled';
  }

  let mods: OtelTracerModules | undefined;
  try {
    mods = await (options.load ?? defaultLoad)();
  } catch (error) {
    options.onError?.(error);
    return 'unavailable';
  }
  if (mods === undefined) return 'unavailable';

  try {
    const provider = mods.createProvider([processor]);
    if (mods.setGlobalTracerProvider(provider)) return 'registered';
    // First-wins: someone (e.g. @vercel/otel) already owns the slot. Don't clobber — tell the user how to
    // feed Next's spans into Bugsee via their existing provider instead.
    options.onError?.(
      new Error(
        'Bugsee: an OpenTelemetry TracerProvider is already registered — kept it and did not register a ' +
          "second. Add Bugsee's SpanProcessor to your provider (e.g. registerOTel({ spanProcessors: " +
          '[processor] })) — get it via registerServer({ onSpanProcessor }).',
      ),
    );
    return 'existing-provider';
  } catch (error) {
    options.onError?.(error);
    return 'error';
  }
}
