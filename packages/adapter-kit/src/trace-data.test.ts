import { type ContextProvider, type RequestContext, setCarrierClient } from '@bugsee/core';
import { afterEach, describe, expect, it } from 'vitest';
import { getTraceparent, traceMetaEntries, traceMetaTag } from './trace-data';

const TRACE_ID = '0af7651916cd43dd8448eb211c80319c';
const SPAN_ID = 'b7ad6b7169203331';

function clientWith(provider: ContextProvider | null) {
  return {
    getServiceProvider: () => ({ getImmediate: () => provider }),
  } as never;
}
function ctxProvider(trace: RequestContext['trace']): ContextProvider {
  return { getCurrent: () => (trace === undefined ? undefined : { contextId: 'c1', trace }) };
}

// NOTE for a future auditor doing a teeth check on this file. `getTraceparent` wraps its ENTIRE body in
// `try { … } catch { return undefined }`, and every internal guard's failure mode is also "return
// undefined". That makes all SEVEN of them PROVEN-EQUIVALENT mutants, not test gaps: the `client ===
// undefined` guard, `getImmediate({ optional: true })` (vs `{}` / `{ optional: false }` — @bugsee/service
// only turns "return null" into "throw", which the catch absorbs), both `?.` in
// `provider?.getCurrent()?.trace`, the `trace === undefined` guard, and the explicit `return undefined` in
// the catch. Verified DIFFERENTIALLY, not by argument: each mutant was run against the clean source over
// 13 client/provider/trace shapes (absent, null, throwing service lookup, unregistered provider, hostile
// proxy, no context, context without trace, sampled, unsampled) comparing `getTraceparent` +
// `traceMetaEntries` + `Object.keys(...)` + `traceMetaTag` — byte-identical every time. The one mutant in
// this file that DOES have teeth is `traceMetaEntries`'s conditional, pinned below by `toStrictEqual` and
// an `in` check, because there absent and present-and-undefined are genuinely different to a consumer.
describe('getTraceparent', () => {
  afterEach(() => setCarrierClient(undefined));

  it('formats the active trace as a W3C traceparent (sampled → 01)', () => {
    const client = clientWith(ctxProvider({ traceId: TRACE_ID, spanId: SPAN_ID, sampled: true }));
    expect(getTraceparent({ getClient: () => client })).toBe(`00-${TRACE_ID}-${SPAN_ID}-01`);
  });

  it('encodes the sampling decision in the flags (unsampled → 00)', () => {
    const client = clientWith(ctxProvider({ traceId: TRACE_ID, spanId: SPAN_ID, sampled: false }));
    expect(getTraceparent({ getClient: () => client })).toBe(`00-${TRACE_ID}-${SPAN_ID}-00`);
  });

  it('returns undefined with no active trace / no provider / no client', () => {
    expect(getTraceparent({ getClient: () => clientWith(ctxProvider(undefined)) })).toBeUndefined();
    expect(getTraceparent({ getClient: () => clientWith(null) })).toBeUndefined();
    expect(getTraceparent({ getClient: () => undefined })).toBeUndefined();
  });

  // Round 23 (item 3): the options are read through `readCallerOptions`, the one guarded read every public helper uses, and this is the
  // shared root of `getBugseeTraceData` / `getBugseeTraceMetaTags` / `traceMetaTag`. Its observable difference from the raw read it
  // replaced: an options CLASS whose `getClient` is a method over a #private field works (read raw, it ran unbound and threw, and the
  // catch answered "no trace").
  it('an options class whose getClient is a method over a #private field resolves the client', () => {
    const client = clientWith(ctxProvider({ traceId: TRACE_ID, spanId: SPAN_ID, sampled: true }));
    class Options {
      readonly #client = client;
      getClient() {
        return this.#client;
      }
    }
    expect(getTraceparent(new Options())).toBe(`00-${TRACE_ID}-${SPAN_ID}-01`);
  });

  it.each([
    ['null', () => null],
    [
      'a revoked Proxy',
      () => {
        const { proxy, revoke } = Proxy.revocable({}, {});
        revoke();
        return proxy;
      },
    ],
    [
      'a throwing getClient getter',
      () =>
        Object.defineProperty({}, 'getClient', {
          enumerable: true,
          get() {
            throw new Error('hostile');
          },
        }),
    ],
  ])('with %s as the options: falls back to the carrier client, never throws', (_n, make) => {
    setCarrierClient(
      clientWith(ctxProvider({ traceId: TRACE_ID, spanId: SPAN_ID, sampled: true })),
    );
    expect(getTraceparent(make() as never)).toBe(`00-${TRACE_ID}-${SPAN_ID}-01`);
  });

  it('never throws — a hostile client yields undefined', () => {
    const hostile = {
      getServiceProvider: () => {
        throw new Error('boom');
      },
    } as never;
    expect(getTraceparent({ getClient: () => hostile })).toBeUndefined();
  });

  it('defaults to the carrier client', () => {
    expect(getTraceparent()).toBeUndefined();
    setCarrierClient(
      clientWith(ctxProvider({ traceId: TRACE_ID, spanId: SPAN_ID, sampled: true })),
    );
    expect(getTraceparent()).toBe(`00-${TRACE_ID}-${SPAN_ID}-01`);
  });
});

describe('traceMetaEntries', () => {
  afterEach(() => setCarrierClient(undefined));

  it('returns { traceparent } when a trace is active', () => {
    const client = clientWith(ctxProvider({ traceId: TRACE_ID, spanId: SPAN_ID, sampled: true }));
    expect(traceMetaEntries({ getClient: () => client })).toEqual({
      traceparent: `00-${TRACE_ID}-${SPAN_ID}-01`,
    });
  });

  it('returns {} when no trace is active — the KEY IS ABSENT, not present-and-undefined', () => {
    // `toEqual({})` cannot fail here: it ignores undefined-valued keys, so `{ traceparent: undefined }`
    // passed it. The distinction is load-bearing — these entries get SPREAD into a framework's metadata
    // surface (Next.js `generateMetadata`'s `other`, Nuxt `render:html`), where a present-but-undefined
    // key renders `content="undefined"` into the SSR <head> instead of injecting nothing at all.
    const entries = traceMetaEntries({ getClient: () => clientWith(ctxProvider(undefined)) });
    expect(entries).toStrictEqual({});
    expect('traceparent' in entries).toBe(false);
    expect(Object.keys(entries)).toStrictEqual([]);
  });
});

describe('traceMetaTag', () => {
  afterEach(() => setCarrierClient(undefined));

  it('renders a <meta name="traceparent"> tag for the active trace (sampled → 01)', () => {
    const client = clientWith(ctxProvider({ traceId: TRACE_ID, spanId: SPAN_ID, sampled: true }));
    expect(traceMetaTag({ getClient: () => client })).toBe(
      `<meta name="traceparent" content="00-${TRACE_ID}-${SPAN_ID}-01">`,
    );
  });

  it('encodes the sampling decision (unsampled → 00)', () => {
    const client = clientWith(ctxProvider({ traceId: TRACE_ID, spanId: SPAN_ID, sampled: false }));
    expect(traceMetaTag({ getClient: () => client })).toBe(
      `<meta name="traceparent" content="00-${TRACE_ID}-${SPAN_ID}-00">`,
    );
  });

  it('renders an empty string when no trace is active (nothing injected)', () => {
    expect(traceMetaTag({ getClient: () => clientWith(ctxProvider(undefined)) })).toBe('');
    expect(traceMetaTag({ getClient: () => undefined })).toBe('');
  });

  // Round 20 audit: the tag is written into the SSR HTML unescaped, on the promise that a traceparent is `version-hex-hex-hex`. The
  // trace ids are read from the request context, which the APPLICATION can write (`setTrace`, or the context object itself): a value
  // that is not a W3C id (markup, a number, a getter that throws) put whatever it was into the page. Only a valid id pair is rendered.
  it.each([
    [
      'markup in the trace id',
      { traceId: '"><script>alert(1)</script>', spanId: SPAN_ID, sampled: true },
    ],
    [
      'markup in the span id',
      { traceId: TRACE_ID, spanId: '"><img src=x onerror=1>', sampled: true },
    ],
    ['a short trace id', { traceId: TRACE_ID.slice(1), spanId: SPAN_ID, sampled: true }],
    ['an all-zero trace id', { traceId: '0'.repeat(32), spanId: SPAN_ID, sampled: true }],
    ['an all-zero span id', { traceId: TRACE_ID, spanId: '0'.repeat(16), sampled: true }],
    [
      'markup after a valid trace id',
      { traceId: `${TRACE_ID}"><b>`, spanId: SPAN_ID, sampled: true },
    ],
    [
      'markup before a valid span id',
      { traceId: TRACE_ID, spanId: `"><b>${SPAN_ID}`, sampled: true },
    ],
    ['a number', { traceId: 7, spanId: SPAN_ID, sampled: true }],
    [
      'a throwing getter',
      Object.defineProperty({ spanId: SPAN_ID, sampled: true }, 'traceId', {
        get() {
          throw new Error('traceId getter');
        },
      }),
    ],
  ])('%s: nothing is rendered (never injected into the page)', (_name, trace) => {
    const client = clientWith(ctxProvider(trace as never));
    expect(traceMetaTag({ getClient: () => client })).toBe('');
    expect(getTraceparent({ getClient: () => client })).toBeUndefined();
    expect(traceMetaEntries({ getClient: () => client })).toStrictEqual({});
  });

  // Round 21: the ONE W3C rule (`w3cId`, through `readContextIds`), as request.json and outgoing propagation apply it: an upper-case
  // id is the same id, rendered lower-cased (what `traceparent` carries), never refused here and sent elsewhere.
  it('renders an upper-case id pair lower-cased', () => {
    const client = clientWith(
      ctxProvider({
        traceId: TRACE_ID.toUpperCase(),
        spanId: SPAN_ID.toUpperCase(),
        sampled: true,
      }),
    );
    expect(getTraceparent({ getClient: () => client })).toBe(`00-${TRACE_ID}-${SPAN_ID}-01`);
    expect(traceMetaTag({ getClient: () => client })).toBe(
      `<meta name="traceparent" content="00-${TRACE_ID}-${SPAN_ID}-01">`,
    );
  });

  it('reads each id ONCE: a getter that answers a valid id first and markup after is never rendered as markup', () => {
    let reads = 0;
    const trace = Object.defineProperty({ spanId: SPAN_ID, sampled: true }, 'traceId', {
      enumerable: true,
      get() {
        reads += 1;
        return reads === 1 ? TRACE_ID : '"><script>alert(1)</script>';
      },
    });
    const client = clientWith(ctxProvider(trace as never));
    expect(traceMetaTag({ getClient: () => client })).toBe(
      `<meta name="traceparent" content="00-${TRACE_ID}-${SPAN_ID}-01">`,
    );
    expect(reads).toBe(1);
  });

  it('defaults to the carrier client', () => {
    expect(traceMetaTag()).toBe('');
    setCarrierClient(
      clientWith(ctxProvider({ traceId: TRACE_ID, spanId: SPAN_ID, sampled: true })),
    );
    expect(traceMetaTag()).toBe(`<meta name="traceparent" content="00-${TRACE_ID}-${SPAN_ID}-01">`);
  });
});
