import type { NetworkEvent } from '@bugsee/protocol';
import { describe, expect, it, vi } from 'vitest';
import { collectHttpSpans, type NetworkSource } from './http-spans';
import type { ResourceServerTiming } from './resource-server-timing';
import type { RecordChildSpanOptions } from './span';

const TRACE = '0af7651916cd43dd8448eb211c80319c';
// By default a request carries a `traceparent` of TRACE, as when the SDK propagates the active trace (#579).
const netEvent = (over: Partial<NetworkEvent>): NetworkEvent =>
  ({
    custom: { headers: { traceparent: `00-${TRACE}-1111111111111111-01` } },
    timestamp: 0,
    id: '',
    sequence: '',
    mechanism: 'fetch',
    url: '',
    method: 'GET',
    type: 'before',
    ...over,
  }) as NetworkEvent;

function fakeNetworkSource() {
  const listeners = new Map<string, Set<(e: NetworkEvent) => void>>();
  const source = {
    on: (name: string, fn: (e: NetworkEvent) => void) => {
      (listeners.get(name) ?? listeners.set(name, new Set()).get(name))?.add(fn);
      return () => {
        listeners.get(name)?.delete(fn);
      };
    },
    onAny: () => () => {},
  } as unknown as NetworkSource;
  const emit = (name: string, e: NetworkEvent) => {
    for (const l of listeners.get(name) ?? []) l(e);
  };
  const count = (name: string) => listeners.get(name)?.size ?? 0;
  return { source, emit, count };
}

function fakeActive() {
  const calls: { op: string; opts: RecordChildSpanOptions }[] = [];
  const span = {
    recordChildSpan: (op: string, opts: RecordChildSpanOptions) => {
      calls.push({ op, opts });
    },
  };
  return { span, calls };
}

describe('collectHttpSpans', () => {
  it('records an http.client span on the active transaction for a completed request', () => {
    const { source, emit } = fakeNetworkSource();
    const { span, calls } = fakeActive();
    collectHttpSpans({ source, getActiveSpan: () => span as never });
    emit(
      'before',
      netEvent({ id: 'r1', timestamp: 1000, method: 'POST', url: 'https://x/a?token=secret' }),
    );
    emit('complete', netEvent({ id: 'r1', timestamp: 1080, status: 201, mechanism: 'fetch' }));
    expect(calls).toEqual([
      {
        op: 'http.client',
        opts: {
          startTimestampMs: 1000,
          endTimestampMs: 1080,
          description: 'POST https://x/a', // query (with the token) stripped — see the userinfo test below
          attributes: { 'http.method': 'POST', 'http.mechanism': 'fetch', 'http.status_code': 201 },
        },
      },
    ]);
  });

  it('never carries `key` / `code` into the span description (query dropped, matrix redacted)', () => {
    const { source, emit } = fakeNetworkSource();
    const { span, calls } = fakeActive();
    collectHttpSpans({ source, getActiveSpan: () => span as never });
    emit(
      'before',
      netEvent({
        id: 'r1',
        timestamp: 1000,
        method: 'GET',
        url: 'https://x/a;key=S1?key=S2&code=S3#code=S4',
      }),
    );
    emit('complete', netEvent({ id: 'r1', timestamp: 1080, status: 200, mechanism: 'fetch' }));
    expect(calls[0]?.opts.description).toBe('GET https://x/a;key=%3Credacted%3E');
  });

  it('redacts URL userinfo credentials from the span description', () => {
    // Stripping `?…` removes query secrets but leaves `user:pass@` completely intact, and the span
    // description is uploaded like any other attribute. node:http supports userinfo and it is routine for
    // private registries and service-to-service calls.
    const { source, emit } = fakeNetworkSource();
    const { span, calls } = fakeActive();
    collectHttpSpans({ source, getActiveSpan: () => span as never });
    emit(
      'before',
      netEvent({ id: 'r1', timestamp: 10, method: 'GET', url: 'http://alice:PWSECRET@reg/pkg' }),
    );
    emit('complete', netEvent({ id: 'r1', timestamp: 50, status: 200 }));
    expect(calls[0]?.opts.description).toBe('GET http://alice:%3Credacted%3E@reg/pkg');
  });

  it('stamps the backend http.server span id read from the response `traceresponse` header', () => {
    const { source, emit } = fakeNetworkSource();
    const { span, calls } = fakeActive();
    collectHttpSpans({ source, getActiveSpan: () => span as never });
    emit('before', netEvent({ id: 'r1', timestamp: 10, method: 'GET', url: 'https://api/x' }));
    emit(
      'complete',
      netEvent({
        id: 'r1',
        timestamp: 50,
        status: 200,
        custom: {
          headers: { traceresponse: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01' },
        },
      }),
    );
    expect(calls[0]?.opts.attributes?.['bugsee.server_span_id']).toBe('b7ad6b7169203331');
  });

  it('case-insensitive header NAME + value (uppercase-hex normalized); ignores unrelated headers', () => {
    const { source, emit } = fakeNetworkSource();
    const { span, calls } = fakeActive();
    collectHttpSpans({ source, getActiveSpan: () => span as never });
    emit('before', netEvent({ id: 'r1', timestamp: 10, method: 'GET', url: 'u' }));
    emit(
      'complete',
      netEvent({
        id: 'r1',
        timestamp: 50,
        custom: {
          headers: {
            'content-type': 'application/json', // an unrelated header is skipped
            Traceresponse: '00-0AF7651916CD43DD8448EB211C80319C-B7AD6B7169203331-01', // uppercase hex
          },
        },
      }),
    );
    expect(calls[0]?.opts.attributes?.['bugsee.server_span_id']).toBe('b7ad6b7169203331'); // lowercased
  });

  it('falls back to `Server-Timing` (traceparent;desc=...) when there is no traceresponse', () => {
    const { source, emit } = fakeNetworkSource();
    const { span, calls } = fakeActive();
    collectHttpSpans({ source, getActiveSpan: () => span as never });
    emit('before', netEvent({ id: 'r1', timestamp: 10, method: 'GET', url: 'u' }));
    emit(
      'complete',
      netEvent({
        id: 'r1',
        timestamp: 50,
        custom: {
          headers: {
            'server-timing':
              'app;dur=5, traceparent;desc="00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01"',
          },
        },
      }),
    );
    expect(calls[0]?.opts.attributes?.['bugsee.server_span_id']).toBe('b7ad6b7169203331');
  });

  it('reads `Server-Timing` when traceparent is the SOLE entry (the real backend format)', () => {
    const { source, emit } = fakeNetworkSource();
    const { span, calls } = fakeActive();
    collectHttpSpans({ source, getActiveSpan: () => span as never });
    emit('before', netEvent({ id: 'r1', timestamp: 10, method: 'GET', url: 'u' }));
    emit(
      'complete',
      netEvent({
        id: 'r1',
        timestamp: 50,
        // No leading `app;dur=5,` — server-instrument emits traceparent as the SOLE entry, which only the
        // regex's `^` alternative matches (the realistic backend case).
        custom: {
          headers: {
            'server-timing':
              'traceparent;desc="00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01"',
          },
        },
      }),
    );
    expect(calls[0]?.opts.attributes?.['bugsee.server_span_id']).toBe('b7ad6b7169203331');
  });

  it('no stamp for invalid / ff-version / zero trace / zero span / no return header', () => {
    const { source, emit } = fakeNetworkSource();
    const { span, calls } = fakeActive();
    collectHttpSpans({ source, getActiveSpan: () => span as never });
    const cases: Array<string | undefined> = [
      'not-valid', // malformed
      'ff-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01', // forbidden `ff` version
      '00-00000000000000000000000000000000-b7ad6b7169203331-01', // all-zero trace id
      '00-0af7651916cd43dd8448eb211c80319c-0000000000000000-01', // all-zero span id
      undefined, // no return header
    ];
    cases.forEach((tr, i) => {
      emit('before', netEvent({ id: `c${i}`, timestamp: 1, method: 'GET', url: 'u' }));
      emit(
        'complete',
        netEvent({
          id: `c${i}`,
          timestamp: 2,
          ...(tr !== undefined ? { custom: { headers: { traceresponse: tr } } } : {}),
        }),
      );
    });
    for (const call of calls) {
      expect(call.opts.attributes?.['bugsee.server_span_id']).toBeUndefined();
    }
    expect(calls).toHaveLength(cases.length);
  });

  it('finishes on error/abort too, and omits a 0 status (cross-origin opaque)', () => {
    const { source, emit } = fakeNetworkSource();
    const { span, calls } = fakeActive();
    collectHttpSpans({ source, getActiveSpan: () => span as never });
    emit('before', netEvent({ id: 'r1', timestamp: 10, method: 'GET', url: 'https://x/img' }));
    emit('error', netEvent({ id: 'r1', timestamp: 30, status: 0, mechanism: 'xhr' }));
    expect(calls[0]?.opts.attributes).toEqual({ 'http.method': 'GET', 'http.mechanism': 'xhr' });
  });

  it('drops a completion with no matching start, and consumes the pending (no double span)', () => {
    const { source, emit } = fakeNetworkSource();
    const { span, calls } = fakeActive();
    collectHttpSpans({ source, getActiveSpan: () => span as never });
    emit('complete', netEvent({ id: 'ghost', timestamp: 5 })); // no `before`
    expect(calls).toEqual([]);
    emit('before', netEvent({ id: 'r1', timestamp: 1, method: 'GET', url: 'u' }));
    emit('complete', netEvent({ id: 'r1', timestamp: 2 }));
    emit('complete', netEvent({ id: 'r1', timestamp: 9 })); // pending already consumed → no second span
    expect(calls).toHaveLength(1);
  });

  it('drops the span when no transaction is in flight', () => {
    const { source, emit } = fakeNetworkSource();
    let active: { recordChildSpan: () => void } | undefined;
    const calls: unknown[] = [];
    collectHttpSpans({ source, getActiveSpan: () => active as never });
    emit('before', netEvent({ id: 'r1', timestamp: 1, method: 'GET', url: 'u' }));
    emit('complete', netEvent({ id: 'r1', timestamp: 2 })); // active is undefined → dropped
    expect(calls).toEqual([]);
  });

  it('caps the http.client spans for ONE transaction and drops the overflow (symmetric with resource/long-task caps)', () => {
    const { source, emit } = fakeNetworkSource();
    const { span, calls } = fakeActive();
    collectHttpSpans({ source, getActiveSpan: () => span as never });
    for (let i = 0; i < 150; i++) {
      emit('before', netEvent({ id: `r${i}`, timestamp: i, method: 'GET', url: `https://x/${i}` }));
      emit('complete', netEvent({ id: `r${i}`, timestamp: i + 1, status: 200 }));
    }
    expect(calls).toHaveLength(100); // MAX_HTTP_SPANS for this transaction — beyond it, dropped
    expect(calls[99]?.opts.description).toBe('GET https://x/99'); // the first 100 are kept, in order
  });

  it('the cap is PER-TRANSACTION: a new active transaction gets a FRESH budget (no session-wide starvation)', () => {
    const { source, emit } = fakeNetworkSource();
    const calls: { op: string; opts: RecordChildSpanOptions }[] = [];
    const mkSpan = () => ({
      recordChildSpan: (op: string, opts: RecordChildSpanOptions) => calls.push({ op, opts }),
    });
    const txnA = mkSpan();
    const txnB = mkSpan();
    let active = txnA;
    collectHttpSpans({ source, getActiveSpan: () => active as never });
    // Transaction A records past its cap (the pageload of a busy SPA).
    for (let i = 0; i < 120; i++) {
      emit(
        'before',
        netEvent({ id: `a${i}`, timestamp: i, method: 'GET', url: `https://x/a${i}` }),
      );
      emit('complete', netEvent({ id: `a${i}`, timestamp: i + 1, status: 200 }));
    }
    expect(calls).toHaveLength(100); // A capped at MAX_HTTP_SPANS
    // A later navigation becomes active → it must record from a FRESH budget, NOT be starved by A's count
    // (under the old session-global counter this request would have been dropped).
    active = txnB;
    emit('before', netEvent({ id: 'b1', timestamp: 200, method: 'GET', url: 'https://x/b1' }));
    emit('complete', netEvent({ id: 'b1', timestamp: 201, status: 200 }));
    expect(calls).toHaveLength(101); // B recorded its first span
  });

  it('counts only RECORDED spans toward the cap — drops (no active span) do not consume the budget', () => {
    const { source, emit } = fakeNetworkSource();
    const { span, calls } = fakeActive();
    let active: typeof span | undefined;
    collectHttpSpans({ source, getActiveSpan: () => active as never });
    // 100 requests complete while there is NO active transaction → all dropped, none counted.
    for (let i = 0; i < 100; i++) {
      emit('before', netEvent({ id: `d${i}`, timestamp: i, method: 'GET', url: `https://x/${i}` }));
      emit('complete', netEvent({ id: `d${i}`, timestamp: i + 1, status: 200 }));
    }
    expect(calls).toHaveLength(0);
    // Now a transaction is active: a real request must still record (the budget wasn't burned by drops).
    active = span;
    emit('before', netEvent({ id: 'real', timestamp: 5, method: 'GET', url: 'https://x/real' }));
    emit('complete', netEvent({ id: 'real', timestamp: 6, status: 200 }));
    expect(calls).toHaveLength(1);
  });

  it('unsubscribes from every stage', () => {
    const { source, count } = fakeNetworkSource();
    const off = collectHttpSpans({ source, getActiveSpan: () => undefined });
    expect(count('before') + count('complete') + count('error') + count('abort')).toBe(4);
    off();
    expect(count('before') + count('complete') + count('error') + count('abort')).toBe(0);
  });
});

// WAVE 3b.4 — an outgoing call belongs to the request that MADE it.
//
// The parent transaction was resolved at COMPLETION time, from a module-scoped single slot that always
// holds the most-recently-started transaction. On the browser that slot is the design ("the single
// active slot follows the MOST RECENT"). On Node it is not: `perf.startTransaction` runs once per INCOMING
// request and a server serves them concurrently, so the slot is "whichever request arrived last" and every
// outgoing call was parented to it regardless of who made it.
//
// That is misattribution, not absence — the worse category. Request A's database call appears in request
// B's trace, under B's traceId and B's root, while A ships with zero children, and nothing signals it. The
// child also starts BEFORE its own parent, which is structurally invalid. A long-poll or SSE request that
// happens to start last holds the slot for its entire lifetime, so every outgoing call from every other
// request during that window lands on it.
//
// The repo already knows this hazard and guards it one line away: `bugsee/src/wire.ts:255-259` gates the
// trace-propagation decorator on `platform.pageload` because the same single slot "would leak the ambient
// transaction's trace across concurrent server requests". The gate was simply missing here.
describe('concurrent requests', () => {
  it('parents each http.client span to the transaction that was active when the call STARTED', () => {
    const { source, emit } = fakeNetworkSource();
    const a = fakeActive();
    const b = fakeActive();
    let active = a.span;
    collectHttpSpans({ source, getActiveSpan: () => active as never });

    // Request A starts its outgoing call…
    emit(
      'before',
      netEvent({ id: 'req-a', timestamp: 1_000_000, url: 'https://db/a', method: 'GET' }),
    );
    // …then request B arrives and takes the slot (this is what a concurrent server does)…
    active = b.span;
    emit(
      'before',
      netEvent({ id: 'req-b', timestamp: 1_000_010, url: 'https://db/b', method: 'GET' }),
    );
    // …and A's call completes last.
    emit(
      'complete',
      netEvent({ id: 'req-a', timestamp: 1_000_020, type: 'complete', status: 200 }),
    );

    expect(a.calls.map((c) => c.opts.description)).toEqual(['GET https://db/a']);
    expect(b.calls).toEqual([]); // B did not make that call and must not be credited with it
  });

  it('never produces a child that starts before its own parent', () => {
    // The structural consequence: a waterfall renderer draws a negative offset. Measured on the broken
    // code — B start 1000010, child start 1000000.
    const { source, emit } = fakeNetworkSource();
    const a = fakeActive();
    const b = fakeActive();
    let active = a.span;
    collectHttpSpans({ source, getActiveSpan: () => active as never });
    emit('before', netEvent({ id: 'x', timestamp: 1_000_000, url: 'https://db/a' }));
    active = b.span;
    emit('complete', netEvent({ id: 'x', timestamp: 1_000_020, type: 'complete' }));
    expect(b.calls).toEqual([]);
    expect(a.calls[0]?.opts.startTimestampMs).toBe(1_000_000);
  });

  it('drops a call that had no transaction when it started', () => {
    // Binding at start also means a call issued outside any transaction stays outside one, rather than
    // being adopted by whichever transaction happens to be running when it finishes.
    const { source, emit } = fakeNetworkSource();
    const b = fakeActive();
    let active: { recordChildSpan: unknown } | undefined;
    collectHttpSpans({ source, getActiveSpan: () => active as never });
    emit('before', netEvent({ id: 'orphan', timestamp: 1_000_000, url: 'https://db/x' }));
    active = b.span;
    emit('complete', netEvent({ id: 'orphan', timestamp: 1_000_020, type: 'complete' }));
    expect(b.calls).toEqual([]);
  });

  it('still records a call whose transaction stayed active throughout — the canary', () => {
    // Without this, "no misattribution" is satisfied by recording nothing at all.
    const { source, emit } = fakeNetworkSource();
    const { span, calls } = fakeActive();
    collectHttpSpans({ source, getActiveSpan: () => span as never });
    emit('before', netEvent({ id: 'ok', timestamp: 1000, url: 'https://db/ok', method: 'POST' }));
    emit('complete', netEvent({ id: 'ok', timestamp: 1200, type: 'complete', status: 201 }));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.opts.description).toBe('POST https://db/ok');
  });

  it('keeps each transaction’s own span budget when several are interleaved', () => {
    // The cap is per-transaction. Binding at start must not collapse two transactions' budgets into one.
    const { source, emit } = fakeNetworkSource();
    const a = fakeActive();
    const b = fakeActive();
    let active = a.span;
    collectHttpSpans({ source, getActiveSpan: () => active as never });
    for (let i = 0; i < 120; i += 1) {
      emit('before', netEvent({ id: `a${i}`, timestamp: 1000 + i, url: 'https://db/a' }));
      emit('complete', netEvent({ id: `a${i}`, timestamp: 1100 + i, type: 'complete' }));
    }
    active = b.span;
    emit('before', netEvent({ id: 'b1', timestamp: 2000, url: 'https://db/b' }));
    emit('complete', netEvent({ id: 'b1', timestamp: 2100, type: 'complete' }));
    expect(a.calls).toHaveLength(100); // A hit its own cap…
    expect(b.calls).toHaveLength(1); // …and B still has its own budget
  });
});

describe('trace-id verification of the return headers (#579)', () => {
  const MY = '0af7651916cd43dd8448eb211c80319c';
  const OTHER = '1bf7651916cd43dd8448eb211c80319d';
  const SPAN = 'b7ad6b7169203331';
  const tp = (trace: string, span = SPAN) => `00-${trace}-${span}-01`;

  function spanIdFor(
    response: Record<string, string>,
    request: Record<string, string> | null = { traceparent: tp(MY, '1111111111111111') },
  ): unknown {
    const { source, emit } = fakeNetworkSource();
    const { span, calls } = fakeActive();
    collectHttpSpans({ source, getActiveSpan: () => span as never });
    emit(
      'before',
      netEvent({
        id: 'r',
        timestamp: 1,
        ...(request !== null ? { custom: { headers: request } } : { custom: {} }),
      }),
    );
    emit('complete', netEvent({ id: 'r', timestamp: 2, custom: { headers: response } }));
    return calls[0]?.opts.attributes?.['bugsee.server_span_id'];
  }

  it('adopts the span id of a traceresponse / Server-Timing that carries the propagated trace id', () => {
    expect(spanIdFor({ traceresponse: tp(MY) })).toBe(SPAN);
    expect(spanIdFor({ 'server-timing': `traceparent;desc="${tp(MY)}"` })).toBe(SPAN);
  });

  it('adopts nothing from a traceresponse / Server-Timing of another trace (replayed, cached, CDN)', () => {
    expect(spanIdFor({ traceresponse: tp(OTHER) })).toBeUndefined();
    expect(spanIdFor({ 'server-timing': `traceparent;desc="${tp(OTHER)}"` })).toBeUndefined();
  });

  it('a foreign traceresponse does not block a matching Server-Timing, and vice versa', () => {
    expect(
      spanIdFor({
        traceresponse: tp(OTHER, 'aaaaaaaaaaaaaaaa'),
        'server-timing': `traceparent;desc="${tp(MY)}"`,
      }),
    ).toBe(SPAN);
    expect(
      spanIdFor({
        traceresponse: tp(MY),
        'server-timing': `traceparent;desc="${tp(OTHER, 'aaaaaaaaaaaaaaaa')}"`,
      }),
    ).toBe(SPAN);
  });

  it('compares the trace ids case-insensitively and finds the request header whatever its case', () => {
    expect(
      spanIdFor(
        { traceresponse: tp(MY.toUpperCase()) },
        { TraceParent: tp(MY, '1111111111111111') },
      ),
    ).toBe(SPAN);
  });

  it('adopts nothing when the request propagated no (or a malformed) traceparent', () => {
    expect(spanIdFor({ traceresponse: tp(MY) }, null)).toBeUndefined();
    expect(spanIdFor({ traceresponse: tp(MY) }, { accept: '*/*' })).toBeUndefined();
    expect(spanIdFor({ traceresponse: tp(MY) }, { traceparent: 'garbage' })).toBeUndefined();
    expect(spanIdFor({ traceresponse: tp(MY) }, { traceparent: '' })).toBeUndefined();
  });

  it('adopts nothing from a response that exposes no headers at all', () => {
    const { source, emit } = fakeNetworkSource();
    const { span, calls } = fakeActive();
    collectHttpSpans({ source, getActiveSpan: () => span as never });
    emit('before', netEvent({ id: 'r', timestamp: 1 }));
    emit('complete', netEvent({ id: 'r', timestamp: 2, custom: {} }));
    expect(calls[0]?.opts.attributes).not.toHaveProperty('bugsee.server_span_id');
  });

  it('ignores malformed return headers', () => {
    expect(spanIdFor({ traceresponse: 'garbage' })).toBeUndefined();
    expect(spanIdFor({ traceresponse: `00-${MY}-xyz-01` })).toBeUndefined();
    expect(spanIdFor({ 'server-timing': 'traceparent;desc="nope"' })).toBeUndefined();
  });

  it('asks Resource Timing for the span id with the propagated trace id, and never when none was propagated', () => {
    const answer = () => ({ status: 'found', spanId: SPAN }) as const;
    const run = (request: Record<string, string> | undefined) => {
      const { source, emit } = fakeNetworkSource();
      const { span, calls } = fakeActive();
      const asked: Array<string | undefined> = [];
      const timing = {
        noteStart: () => {},
        match: (_r: unknown, t: string | undefined) => {
          asked.push(t);
          return answer();
        },
        matchNetwork: () => ({ status: 'none' }),
        matchResource: () => ({ status: 'none' }),
        onEntries: () => () => {},
        dispose: () => {},
      } as unknown as ResourceServerTiming;
      collectHttpSpans({
        source,
        getActiveSpan: () => span as never,
        resourceServerTiming: timing,
      });
      emit(
        'before',
        netEvent({
          id: 'r',
          timestamp: 1,
          custom: request === undefined ? {} : { headers: request },
        }),
      );
      emit('complete', netEvent({ id: 'r', timestamp: 2, custom: { headers: {} } }));
      return { asked, id: calls[0]?.opts.attributes?.['bugsee.server_span_id'] };
    };
    expect(run({ traceparent: tp(MY, '1111111111111111') })).toEqual({ asked: [MY], id: SPAN });
    expect(run(undefined)).toEqual({ asked: [], id: undefined });
  });
});

describe('Resource Timing matcher: cross-origin backend span id and diagnostic fields', () => {
  type Match = ReturnType<ResourceServerTiming['match']>;
  type ResMatch = ReturnType<ResourceServerTiming['matchResource']>;
  type NetMatch = ReturnType<ResourceServerTiming['matchNetwork']>;
  // `resource` defaults to the span-id answer's status (same matcher: found/wait/none coincide) with no attributes.
  let networkAnswer: () => NetMatch = () => ({ status: 'none' });
  function fakeTiming(answer: () => Match, resource?: () => ResMatch) {
    const listeners = new Set<() => void>();
    const starts: Array<[string, string]> = [];
    const matched: Array<Record<string, unknown>> = [];
    const matchedTrace: Array<string | undefined> = [];
    const matchedNetwork: Array<Record<string, unknown>> = [];
    const network = (): NetMatch => networkAnswer();
    const matchedResource: Array<Record<string, unknown>> = [];
    const timing = {
      noteStart: (id: string, url: string) => {
        starts.push([id, url]);
      },
      match: (r: Record<string, unknown>, expectedTraceId?: string) => {
        matched.push(r);
        matchedTrace.push(expectedTraceId);
        return answer();
      },
      matchNetwork: (r: Record<string, unknown>) => {
        matchedNetwork.push(r);
        return network();
      },
      matchResource: (r: Record<string, unknown>) => {
        matchedResource.push(r);
        if (resource !== undefined) return resource();
        const a = answer();
        return a.status === 'found' ? { status: 'found', attributes: {} } : a;
      },
      onEntries: (l: () => void) => {
        listeners.add(l);
        return () => {
          listeners.delete(l);
        };
      },
      dispose: vi.fn(),
    } as unknown as ResourceServerTiming;
    return {
      timing,
      starts,
      matched,
      matchedTrace,
      matchedNetwork,
      matchedResource,
      fire: () => {
        for (const l of [...listeners]) l();
      },
      listeners,
    };
  }
  function activeWithHandle() {
    const calls: { op: string; opts: RecordChildSpanOptions }[] = [];
    const handles: { setAttribute: ReturnType<typeof vi.fn> }[] = [];
    const state = { finished: false };
    const span = {
      isFinished: () => state.finished,
      recordChildSpan: (op: string, opts: RecordChildSpanOptions) => {
        calls.push({ op, opts });
        const h = { setAttribute: vi.fn() };
        handles.push(h);
        return h;
      },
    };
    return { span, calls, handles, state };
  }
  const run = (
    answer: () => Match,
    extra: Partial<Parameters<typeof collectHttpSpans>[0]> = {},
    headers?: Record<string, string>,
    resource?: () => ResMatch,
  ) => {
    const { source, emit } = fakeNetworkSource();
    const a = activeWithHandle();
    const t = fakeTiming(answer, resource);
    collectHttpSpans({
      source,
      getActiveSpan: () => a.span as never,
      resourceServerTiming: t.timing,
      ...extra,
    });
    emit(
      'before',
      netEvent({ id: 'r1', timestamp: 1000, url: 'https://api.x/a?q=1', mechanism: 'xhr' }),
    );
    emit(
      'complete',
      netEvent({
        id: 'r1',
        timestamp: 1040,
        mechanism: 'xhr',
        ...(headers !== undefined ? { custom: { headers } } : {}),
      }),
    );
    return { ...a, ...t, emit };
  };

  it('notes every request start (raw url) even when there is no active transaction', () => {
    const { source, emit } = fakeNetworkSource();
    const t = fakeTiming(() => ({ status: 'none' }));
    collectHttpSpans({ source, getActiveSpan: () => undefined, resourceServerTiming: t.timing });
    emit('before', netEvent({ id: 'z', timestamp: 7, url: 'https://api.x/a?q=1' }));
    expect(t.starts).toEqual([['z', 'https://api.x/a?q=1']]);
  });

  it('does not note ws/sse/other mechanisms as competitors', () => {
    const { source, emit } = fakeNetworkSource();
    const t = fakeTiming(() => ({ status: 'none' }));
    collectHttpSpans({ source, getActiveSpan: () => undefined, resourceServerTiming: t.timing });
    emit('before', netEvent({ id: 'w', mechanism: 'ws' as never, url: 'wss://x' }));
    emit('before', netEvent({ id: 'f', mechanism: 'fetch', url: 'https://x/f' }));
    emit('before', netEvent({ id: 'x', mechanism: 'xhr', url: 'https://x/x' }));
    expect(t.starts.map((s) => s[0])).toEqual(['f', 'x']);
  });

  it('stamps the id immediately when the entry is already there', () => {
    const r = run(() => ({ status: 'found', spanId: 'b7ad6b7169203331' }));
    expect(r.calls[0]?.opts.attributes?.['bugsee.server_span_id']).toBe('b7ad6b7169203331');
    expect(r.matched).toEqual([{ id: 'r1', mechanism: 'xhr' }]);
  });

  it('never asks when the response headers already gave the id (header path wins)', () => {
    const r = run(
      () => ({ status: 'found', spanId: 'ffffffffffffffff' }),
      {},
      {
        traceresponse: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
      },
    );
    expect(r.calls[0]?.opts.attributes?.['bugsee.server_span_id']).toBe('b7ad6b7169203331');
    expect(r.matched).toEqual([]);
  });

  it("stamps the entry's Resource Timing fields on the span, even when the headers gave the span id (#496)", () => {
    const attributes = { 'network.protocol.name': 'http', 'network.protocol.version': '2' };
    const r = run(
      () => ({ status: 'found', spanId: 'ffffffffffffffff' }),
      {},
      { traceresponse: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01' },
      () => ({ status: 'found', attributes }),
    );
    expect(r.calls[0]?.opts.attributes).toMatchObject(attributes);
    expect(r.calls[0]?.opts.attributes?.['bugsee.server_span_id']).toBe('b7ad6b7169203331');
    expect(r.matched).toEqual([]); // the span id was not asked for
    expect(r.matchedResource).toEqual([{ id: 'r1', mechanism: 'xhr' }]);
  });

  it("fields never override the span's own http.* attributes", () => {
    const r = run(
      () => ({ status: 'none' }),
      {},
      undefined,
      () => ({ status: 'found', attributes: { 'http.method': 'EVIL', 'http.mechanism': 'EVIL' } }),
    );
    expect(r.calls[0]?.opts.attributes).toMatchObject({
      'http.method': 'GET',
      'http.mechanism': 'xhr',
    });
  });

  it('late entry with the headers span id already known: stamps fields only, never asks for the span id', () => {
    let res: ResMatch = { status: 'wait' };
    const r = run(
      () => ({ status: 'found', spanId: 'ffffffffffffffff' }),
      { now: () => 1100 },
      { traceresponse: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01' },
      () => res,
    );
    res = {
      status: 'found',
      attributes: { 'resource.delivery_type': 'cache', 'resource.content_encoding': 'br' },
    };
    r.fire();
    expect(r.handles[0]?.setAttribute.mock.calls).toEqual([
      ['resource.delivery_type', 'cache'],
      ['resource.content_encoding', 'br'],
    ]);
    expect(r.matched).toEqual([]);
  });

  it('late entry: stamps both the fields and the span id when both were awaited', () => {
    let answer: Match = { status: 'wait' };
    let res: ResMatch = { status: 'wait' };
    const r = run(
      () => answer,
      { now: () => 1100 },
      undefined,
      () => res,
    );
    answer = { status: 'found', spanId: 'b7ad6b7169203331' };
    res = { status: 'found', attributes: { 'network.protocol.version': '3' } };
    r.fire();
    expect(r.handles[0]?.setAttribute.mock.calls).toEqual([
      ['network.protocol.version', '3'],
      ['bugsee.server_span_id', 'b7ad6b7169203331'],
    ]);
    // both the immediate ask and the late re-ask carry the trace id the request propagated (#579)
    expect(r.matchedTrace).toEqual([
      '0af7651916cd43dd8448eb211c80319c',
      '0af7651916cd43dd8448eb211c80319c',
    ]);
  });

  it('late entry that is fields-only (no Server-Timing id) stamps just the fields', () => {
    let res: ResMatch = { status: 'wait' };
    const r = run(
      () => ({ status: 'none' }),
      { now: () => 1100 },
      undefined,
      () => res,
    );
    res = { status: 'found', attributes: { 'network.protocol.name': 'http' } };
    r.fire();
    expect(r.handles[0]?.setAttribute.mock.calls).toEqual([['network.protocol.name', 'http']]);
  });

  it('`none` -> span recorded without the attribute and nothing is waited on', () => {
    const r = run(() => ({ status: 'none' }));
    expect(r.calls[0]?.opts.attributes).not.toHaveProperty('bugsee.server_span_id');
    expect(r.handles[0]?.setAttribute).not.toHaveBeenCalled();
    r.fire();
    expect(r.matched).toHaveLength(1); // not re-asked
  });

  it('`wait` -> span recorded now, enriched through the handle when the entry arrives', () => {
    let answer: Match = { status: 'wait' };
    const r = run(() => answer, { now: () => 1100 });
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]?.opts.attributes).not.toHaveProperty('bugsee.server_span_id');
    r.fire(); // still waiting
    expect(r.handles[0]?.setAttribute).not.toHaveBeenCalled();
    answer = { status: 'found', spanId: 'b7ad6b7169203331' };
    r.fire();
    expect(r.handles[0]?.setAttribute).toHaveBeenCalledWith(
      'bugsee.server_span_id',
      'b7ad6b7169203331',
    );
    r.fire(); // resolved -> no longer tracked
    expect(r.handles[0]?.setAttribute).toHaveBeenCalledTimes(1);
  });

  it('a waiting request that later turns ambiguous is dropped, never stamped', () => {
    let answer: Match = { status: 'wait' };
    const r = run(() => answer, { now: () => 1100 });
    answer = { status: 'none' };
    r.fire();
    answer = { status: 'found', spanId: 'b7ad6b7169203331' };
    r.fire();
    expect(r.handles[0]?.setAttribute).not.toHaveBeenCalled();
  });

  it('stops waiting once the owning transaction finished (its wire is already serialized)', () => {
    let answer: Match = { status: 'wait' };
    const r = run(() => answer, { now: () => 1100 });
    r.state.finished = true;
    r.fire();
    expect(r.matched).toHaveLength(1); // dropped without being re-asked
    answer = { status: 'found', spanId: 'b7ad6b7169203331' };
    r.fire();
    expect(r.handles[0]?.setAttribute).not.toHaveBeenCalled();
  });

  it('a new waiting request prunes stale ones (retention is bounded at 50 and shrinks on new activity)', () => {
    const { source, emit } = fakeNetworkSource();
    const a1 = activeWithHandle();
    const a2 = activeWithHandle();
    let current = a1;
    const t = fakeTiming(() => ({ status: 'wait' }));
    collectHttpSpans({
      source,
      getActiveSpan: () => current.span as never,
      resourceServerTiming: t.timing,
      now: () => 1100,
    });
    emit('before', netEvent({ id: 'r1', timestamp: 1000, url: 'https://api.x/a' }));
    emit('complete', netEvent({ id: 'r1', timestamp: 1040 }));
    a1.state.finished = true; // its transaction ends; the page then goes quiet
    current = a2;
    emit('before', netEvent({ id: 'r2', timestamp: 1050, url: 'https://api.x/a' }));
    emit('complete', netEvent({ id: 'r2', timestamp: 1060 }));
    t.matchedResource.length = 0;
    t.fire();
    expect(t.matchedResource.map((m) => m.id)).toEqual(['r2']); // r1 was pruned when r2 queued
  });

  it('prunes stale entries BEFORE enforcing the 50 cap (a fresh one is not displaced by a stale one)', () => {
    const { source, emit } = fakeNetworkSource();
    const live = activeWithHandle();
    const dying = activeWithHandle();
    let current = live;
    let answer: Match = { status: 'wait' };
    const t = fakeTiming(() => answer);
    collectHttpSpans({
      source,
      getActiveSpan: () => current.span as never,
      resourceServerTiming: t.timing,
      now: () => 1100,
    });
    const request = (id: string): void => {
      emit('before', netEvent({ id, timestamp: 1000, url: 'https://api.x/a' }));
      emit('complete', netEvent({ id, timestamp: 1040 }));
    };
    request('fresh0'); // live owner, oldest in the list
    current = dying;
    request('stale'); // owner will finish
    dying.state.finished = true;
    current = live;
    for (let i = 1; i < 49; i++) request(`fresh${i}`); // exactly 50 queued (fresh0, stale, fresh1..48)
    request('fresh49'); // would overflow: prune drops `stale`, so fresh0 must NOT be evicted
    answer = { status: 'found', spanId: 'b7ad6b7169203331' };
    t.fire();
    expect(live.handles[0]?.setAttribute).toHaveBeenCalledTimes(1); // fresh0 survived
  });

  it('expires on the real wall clock by default (Date.now), exactly 30 s after the request ended', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(2_000);
      const answer: Match = { status: 'wait' };
      const r = run(() => answer); // no `now` injected: request ended at 1040
      vi.setSystemTime(1040 + 30_000);
      r.fire(); // still inside the grace
      expect(r.matchedResource).toHaveLength(2);
      vi.setSystemTime(1040 + 30_001);
      r.fire(); // expired
      expect(r.matchedResource).toHaveLength(2);
      r.fire();
      expect(r.matchedResource).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives up on a waiting request after 30s (measured from its end)', () => {
    let now = 1040;
    const answer: Match = { status: 'wait' };
    const r = run(() => answer, { now: () => now });
    now = 1040 + 30_000;
    r.fire(); // at the limit: still waiting
    expect(r.matchedResource).toHaveLength(2);
    now = 1040 + 30_001;
    r.fire(); // expired: dropped without being asked
    expect(r.matchedResource).toHaveLength(2);
    r.fire();
    expect(r.matchedResource).toHaveLength(2);
  });

  it('caps the waiting list at 50 (the oldest is dropped)', () => {
    const { source, emit } = fakeNetworkSource();
    const a = activeWithHandle();
    let answer: Match = { status: 'wait' };
    const t = fakeTiming(() => answer);
    collectHttpSpans({
      source,
      getActiveSpan: () => a.span as never,
      resourceServerTiming: t.timing,
      now: () => 1100,
    });
    for (let i = 0; i < 51; i++) {
      emit('before', netEvent({ id: `r${i}`, timestamp: 1000 + i, url: 'https://api.x/a' }));
      emit('complete', netEvent({ id: `r${i}`, timestamp: 1001 + i }));
    }
    answer = { status: 'found', spanId: 'b7ad6b7169203331' };
    t.fire();
    expect(a.handles[0]?.setAttribute).not.toHaveBeenCalled(); // r0 evicted
    expect(a.handles[1]?.setAttribute).toHaveBeenCalledTimes(1);
    expect(a.handles[50]?.setAttribute).toHaveBeenCalledTimes(1);
  });

  it('on overflow the waiting list drops a fields-only waiter before a span-id waiter', () => {
    const { source, emit } = fakeNetworkSource();
    const a = activeWithHandle();
    const t = fakeTiming(
      () => ({ status: 'wait' }),
      () => ({ status: 'wait' }),
    );
    collectHttpSpans({
      source,
      getActiveSpan: () => a.span as never,
      resourceServerTiming: t.timing,
      now: () => 1100,
    });
    const traceresponse = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
    for (let i = 0; i < 51; i++) {
      emit('before', netEvent({ id: `r${i}`, timestamp: 1000 + i, url: 'https://api.x/a' }));
      // r0 needs the span id; the rest already have it from headers (fields only)
      emit(
        'complete',
        netEvent({
          id: `r${i}`,
          timestamp: 1001 + i,
          ...(i > 0 ? { custom: { headers: { traceresponse } } } : {}),
        }),
      );
    }
    t.matchedResource.length = 0;
    t.fire();
    const asked = t.matchedResource.map((m) => m.id);
    expect(asked).toHaveLength(50);
    expect(asked).toContain('r0'); // the span-id waiter survived
    expect(asked).not.toContain('r1'); // the oldest fields-only waiter was dropped
  });

  it('after teardown nothing is re-asked or stamped, and a span without a handle is tolerated', () => {
    const { source, emit } = fakeNetworkSource();
    let answer: Match = { status: 'wait' };
    const t = fakeTiming(() => answer);
    const a = activeWithHandle();
    const noHandle = {
      isFinished: () => false,
      recordChildSpan: () => undefined, // a legacy Span implementation: no handle
    };
    let current: unknown = a.span;
    const off = collectHttpSpans({
      source,
      getActiveSpan: () => current as never,
      resourceServerTiming: t.timing,
      now: () => 1100,
    });
    emit('before', netEvent({ id: 'r1', timestamp: 1000, url: 'https://api.x/a' }));
    emit('complete', netEvent({ id: 'r1', timestamp: 1040 }));
    current = noHandle;
    emit('before', netEvent({ id: 'r2', timestamp: 1050, url: 'https://api.x/a' }));
    expect(() => emit('complete', netEvent({ id: 'r2', timestamp: 1060 }))).not.toThrow();
    t.matchedResource.length = 0;
    t.fire();
    expect(t.matchedResource.map((m) => m.id)).toEqual(['r1']); // r2 was never queued (nothing to enrich)
    off();
    answer = { status: 'found', spanId: 'b7ad6b7169203331' };
    t.fire(); // listeners are gone: a late arrival must not reach the old handle
    expect(a.handles[0]?.setAttribute).not.toHaveBeenCalled();
  });

  it('teardown unsubscribes from the matcher and disposes it', () => {
    const { source, emit } = fakeNetworkSource();
    const a = activeWithHandle();
    const t = fakeTiming(() => ({ status: 'wait' }));
    const off = collectHttpSpans({
      source,
      getActiveSpan: () => a.span as never,
      resourceServerTiming: t.timing,
    });
    emit('before', netEvent({ id: 'r1', timestamp: 1, url: 'https://api.x/a' }));
    emit('complete', netEvent({ id: 'r1', timestamp: 2 }));
    expect(t.listeners.size).toBe(1);
    off();
    expect(t.listeners.size).toBe(0);
    expect(t.timing.dispose).toHaveBeenCalledTimes(1);
  });

  it('is entirely off when no matcher is supplied (no handle needed from the span)', () => {
    const { source, emit } = fakeNetworkSource();
    const { span, calls } = fakeActive();
    collectHttpSpans({ source, getActiveSpan: () => span as never });
    emit('before', netEvent({ id: 'r1', timestamp: 1, url: 'https://api.x/a' }));
    emit('complete', netEvent({ id: 'r1', timestamp: 2 }));
    expect(calls).toHaveLength(1);
  });
  describe('no outgoing traceparent: Resource Timing as network-delivery proof (#579)', () => {
    const SPAN = 'b7ad6b7169203331';
    const ENTRY_SPAN = 'c1c1c1c1c1c1c1c1';
    const TR = `00-0af7651916cd43dd8448eb211c80319c-${SPAN}-01`;
    const noTp = (response?: Record<string, string>) => {
      const { source, emit } = fakeNetworkSource();
      const a = activeWithHandle();
      const t = fakeTiming(
        () => ({ status: 'none' }),
        () => {
          const n = networkAnswer(); // the same matcher answers both, as the real one does
          return n.status === 'found' ? { status: 'found', attributes: {} } : n;
        },
      );
      collectHttpSpans({
        source,
        getActiveSpan: () => a.span as never,
        resourceServerTiming: t.timing,
        now: () => 1100,
      });
      emit('before', netEvent({ id: 'r1', timestamp: 1000, custom: {} }));
      emit(
        'complete',
        netEvent({
          id: 'r1',
          timestamp: 1040,
          ...(response !== undefined ? { custom: { headers: response } } : {}),
        }),
      );
      return { ...a, ...t };
    };
    const attr = (r: { calls: Array<{ opts: RecordChildSpanOptions }> }) =>
      r.calls[0]?.opts.attributes?.['bugsee.server_span_id'];

    it('adopts the response-header span id once the entry proves a network delivery', () => {
      networkAnswer = () => ({ status: 'found', spanId: undefined });
      const r = noTp({ traceresponse: TR });
      expect(attr(r)).toBe(SPAN);
      expect(r.matchedNetwork).toEqual([{ id: 'r1', mechanism: 'fetch' }]);
      expect(r.matched).toEqual([]); // the strict matcher is never asked without a trace id
    });

    it('also reads a same-origin Server-Timing header as the candidate', () => {
      networkAnswer = () => ({ status: 'found', spanId: undefined });
      expect(attr(noTp({ 'server-timing': `traceparent;desc="${TR}"` }))).toBe(SPAN);
    });

    it('prefers the header span id over the entry span id; falls back to the entry (cross-origin)', () => {
      networkAnswer = () => ({ status: 'found', spanId: ENTRY_SPAN });
      expect(attr(noTp({ traceresponse: TR }))).toBe(SPAN);
      expect(attr(noTp())).toBe(ENTRY_SPAN);
    });

    it('adopts nothing without proof, however good the header looks (cache, ambiguous, unproven)', () => {
      networkAnswer = () => ({ status: 'none' });
      expect(attr(noTp({ traceresponse: TR }))).toBeUndefined();
    });

    it('adopts nothing when the proof holds but there is no span id anywhere', () => {
      networkAnswer = () => ({ status: 'found', spanId: undefined });
      expect(attr(noTp())).toBeUndefined();
      expect(attr(noTp({ traceresponse: 'garbage' }))).toBeUndefined();
    });

    it('waits for the entry, then stamps the header candidate (late, bounded waiter)', () => {
      networkAnswer = () => ({ status: 'wait' });
      const r = noTp({ traceresponse: TR });
      expect(attr(r)).toBeUndefined();
      expect(r.handles[0]?.setAttribute).not.toHaveBeenCalled();
      networkAnswer = () => ({ status: 'found', spanId: undefined });
      r.fire();
      expect(r.handles[0]?.setAttribute).toHaveBeenCalledWith('bugsee.server_span_id', SPAN);
      r.fire();
      expect(r.handles[0]?.setAttribute).toHaveBeenCalledTimes(1); // resolved: no longer tracked
    });

    it('a late entry that turns out not to be a network delivery stamps nothing', () => {
      networkAnswer = () => ({ status: 'wait' });
      const r = noTp({ traceresponse: TR });
      networkAnswer = () => ({ status: 'none' });
      r.fire();
      expect(r.handles[0]?.setAttribute).not.toHaveBeenCalled();
    });

    it('without a matcher (Node, no Resource Timing) nothing is adopted', () => {
      const { source, emit } = fakeNetworkSource();
      const { span, calls } = fakeActive();
      collectHttpSpans({ source, getActiveSpan: () => span as never });
      emit('before', netEvent({ id: 'r1', timestamp: 1, custom: {} }));
      emit(
        'complete',
        netEvent({ id: 'r1', timestamp: 2, custom: { headers: { traceresponse: TR } } }),
      );
      expect(calls[0]?.opts.attributes).not.toHaveProperty('bugsee.server_span_id');
    });

    it('a propagated trace id keeps the strict check: a foreign header is not rescued by network proof', () => {
      networkAnswer = () => ({ status: 'found', spanId: ENTRY_SPAN });
      const r = run(
        () => ({ status: 'none' }),
        {},
        { traceresponse: '00-1bf7651916cd43dd8448eb211c80319d-b7ad6b7169203331-01' },
      );
      expect(r.calls[0]?.opts.attributes).not.toHaveProperty('bugsee.server_span_id');
      expect(r.matchedNetwork).toEqual([]);
    });
  });
});
