import { describe, expect, it } from 'vitest';
import { buildTracePropagationDecorator } from './trace-propagation';

const TID = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SID = 'bbbbbbbbbbbbbbbb';
const req = (url: string, headers: Record<string, string> = {}) => ({
  url,
  method: 'GET',
  headers,
});
const store = (trace?: { traceId: string; spanId: string; sampled: boolean }) => ({
  getCurrent: () => (trace === undefined ? { contextId: 'c' } : { contextId: 'c', trace }),
});
const api = (sessionId = 'sess1') => ({ sessionId });

describe('buildTracePropagationDecorator', () => {
  it('returns undefined when propagateTrace is false (the kill-switch — nothing ever injected)', () => {
    expect(
      buildTracePropagationDecorator(store({ traceId: TID, spanId: SID, sampled: true }), api(), {
        propagateTrace: false,
        tracePropagationTargets: ['x'],
      }),
    ).toBeUndefined();
  });

  it('injects traceparent + bugsee= from the active per-request context for an allowlisted target', () => {
    const d = buildTracePropagationDecorator(
      store({ traceId: TID, spanId: SID, sampled: true }),
      api('sess9'),
      { tracePropagationTargets: ['internal.svc'] },
    );
    expect(d?.(req('https://internal.svc/api'))).toEqual({
      traceparent: `00-${TID}-${SID}-01`,
      tracestate: 'bugsee=r1:ssess9', // record flag + the launch session-correlation id
    });
  });

  it('does NOT propagate to a non-allowlisted (third-party) target — no trace leak (no same-origin on Node)', () => {
    const d = buildTracePropagationDecorator(
      store({ traceId: TID, spanId: SID, sampled: true }),
      api(),
      {}, // no targets → nothing is allowed on Node
    );
    expect(d?.(req('https://api.stripe.com/charge'))).toBeUndefined();
  });

  // An empty entry used to match every URL (the trace + session ids went to every third party).
  it('an empty-string target propagates to nobody; an invalid list is reported through onError', () => {
    const errors: unknown[] = [];
    const d = buildTracePropagationDecorator(
      store({ traceId: TID, spanId: SID, sampled: true }),
      api(),
      { tracePropagationTargets: ['', 7 as never], onError: (e) => errors.push(e) },
    );
    expect(d?.(req('https://api.stripe.com/charge'))).toBeUndefined();
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toMatch(/tracePropagationTargets entries/);
  });

  it('does nothing when no per-request trace is active', () => {
    const d = buildTracePropagationDecorator(store(undefined), api(), {
      tracePropagationTargets: ['svc'],
    });
    expect(d?.(req('https://svc.internal/'))).toBeUndefined();
  });

  it('reflects the context sampled=false in the traceparent flags (00)', () => {
    const d = buildTracePropagationDecorator(
      store({ traceId: TID, spanId: SID, sampled: false }),
      api(),
      { tracePropagationTargets: ['svc'] },
    );
    expect(d?.(req('https://svc.internal/'))?.traceparent).toBe(`00-${TID}-${SID}-00`);
  });

  it('a throwing context source degrades to no headers — never throws into the fetch', () => {
    // The decorator runs inline in the wrapped fetch (before the original), so a throw here would
    // propagate synchronously out of the APPLICATION's own fetch() call. Same fail-safe as every
    // other read of the integrator-replaceable store: degrade to "no active trace".
    const failing = {
      getCurrent: (): { trace?: { traceId: string; spanId: string; sampled: boolean } } => {
        throw new Error('custom store broken');
      },
    };
    const d = buildTracePropagationDecorator(failing, api(), {
      tracePropagationTargets: ['svc'],
    });
    let headers: unknown;
    expect(() => {
      headers = d?.(req('https://svc.internal/'));
    }).not.toThrow();
    expect(headers).toBeUndefined();
  });

  // Round 20 audit: the trace is read from the request context, which the APPLICATION can write. A trace whose ids are not W3C ids (a
  // number, markup, upper-case hex), or whose fields cannot be read (a throwing getter, a revoked Proxy), must send NO traceparent:
  // a malformed one reached the allowlisted downstream service, and a getter was read again for every id it was asked for.
  it.each([
    ['a number trace id', { traceId: 7, spanId: SID, sampled: true }],
    ['an all-zero trace id', { traceId: '0'.repeat(32), spanId: SID, sampled: true }],
    ['an all-zero span id', { traceId: TID, spanId: '0'.repeat(16), sampled: true }],
    ['a trailing extra field', { traceId: `${TID}-00`, spanId: SID, sampled: true }],
    ['a short span id', { traceId: TID, spanId: SID.slice(1), sampled: true }],
    ['a span id with a prefix', { traceId: TID, spanId: `x-${SID}`, sampled: true }],
    ['a span id with a suffix', { traceId: TID, spanId: `${SID}0`, sampled: true }],
    [
      'a throwing span getter',
      Object.defineProperty({ traceId: TID, sampled: true }, 'spanId', {
        get() {
          throw new Error('spanId getter');
        },
      }),
    ],
  ])('%s: no traceparent is sent, nothing thrown', (_name, trace) => {
    const d = buildTracePropagationDecorator(
      { getCurrent: () => ({ contextId: 'c', trace }) as never },
      api(),
      { tracePropagationTargets: ['svc'] },
    );
    let headers: unknown;
    expect(() => {
      headers = d?.(req('https://svc.internal/'));
    }).not.toThrow();
    expect(headers).toBeUndefined();
  });

  // Round 21: the ONE W3C rule (`w3cId`, through `readContextIds`), as request.json and the SSR traceparent apply it: an upper-case
  // id is the same id, propagated lower-cased.
  it('propagates an upper-case id pair lower-cased', () => {
    const trace = { traceId: TID.toUpperCase(), spanId: SID.toUpperCase(), sampled: true };
    const d = buildTracePropagationDecorator(
      { getCurrent: () => ({ contextId: 'c', trace }) },
      api('s'),
      { tracePropagationTargets: ['svc'] },
    );
    expect(d?.(req('https://svc.internal/'))).toMatchObject({ traceparent: `00-${TID}-${SID}-01` });
  });

  it('reads the trace ONCE per request (a getter is not asked again for each id)', () => {
    let reads = 0;
    const context = Object.defineProperty({ contextId: 'c' }, 'trace', {
      get() {
        reads += 1;
        return { traceId: TID, spanId: SID, sampled: true };
      },
    });
    const d = buildTracePropagationDecorator({ getCurrent: () => context as never }, api('s'), {
      tracePropagationTargets: ['svc'],
    });
    expect(d?.(req('https://svc.internal/'))).toMatchObject({ traceparent: `00-${TID}-${SID}-01` });
    expect(reads).toBe(1);
  });
});
