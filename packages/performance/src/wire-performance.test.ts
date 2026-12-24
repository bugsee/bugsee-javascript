import { type BugseeClient, type Clock, ClockToken, type Scheduler } from '@bugsee/core';
import type { NetworkEvent } from '@bugsee/protocol';
import { describe, expect, it, vi } from 'vitest';
import { createSingleSlotActiveSpanStore } from './active-span-store';
import type { PerformanceApi } from './controller';
import type { NetworkSource } from './http-spans';
import type { InteractionDetailLike, InteractionSource } from './interactions';
import type { NavigationDetailLike, NavigationSource } from './navigations';
import { serializeTransaction, type Transaction, type TransactionWire } from './span';
import type { WebVitalsEnv } from './web-vitals/env';
import { type WirePerformanceOptions, wirePerformance } from './wire-performance';

// A request propagates a traceparent of this trace (the response must echo it to be adopted, #579).
const netEvent = (over: Partial<NetworkEvent>): NetworkEvent =>
  ({
    custom: { headers: { traceparent: '00-0af7651916cd43dd8448eb211c80319c-1111111111111111-01' } },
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
      return () => listeners.get(name)?.delete(fn);
    },
    onAny: () => () => {},
  } as unknown as NetworkSource;
  const emit = (name: string, e: NetworkEvent) => {
    for (const l of listeners.get(name) ?? []) l(e);
  };
  return { source, emit };
}

function fakeNavSource() {
  const listeners = new Set<(d: NavigationDetailLike) => void>();
  const source = {
    on: (_n: string, fn: (d: NavigationDetailLike) => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    onAny: () => () => {},
  } as unknown as NavigationSource;
  const emit = (d: NavigationDetailLike) => {
    for (const l of listeners) l(d);
  };
  return { source, emit };
}

function fakeInteractionSource() {
  const listeners = new Set<(d: InteractionDetailLike) => void>();
  const source = {
    on: (_n: string, fn: (d: InteractionDetailLike) => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    onAny: () => () => {},
  } as unknown as InteractionSource;
  const emit = (d: InteractionDetailLike) => {
    for (const l of listeners) l(d);
  };
  return { source, emit };
}

const clock: Clock = { wallNow: () => 1000, monotonicNow: () => 0 };

function fakeClient() {
  const registry = new Map<string, unknown>();
  const state = { launched: true };
  const client = {
    isLaunched: () => state.launched,
    getService: (token: unknown) => (token === ClockToken ? clock : undefined),
    registerExt: (name: string, api: unknown) => registry.set(name, api),
    ext: (name: string) => registry.get(name),
    addCaptureProvider: () => {}, // the perf provider is unused by these uploader/http-span tests
  } as unknown as BugseeClient;
  return {
    client,
    state,
    perf: () => registry.get('performance') as PerformanceApi | undefined,
  };
}

function fakeScheduler() {
  const scheduled: { ms: number }[] = [];
  const cleared: unknown[] = [];
  let cb: (() => void) | undefined;
  const scheduler: Scheduler = {
    setInterval: (fn, ms) => {
      scheduled.push({ ms });
      cb = fn as () => void;
      return 'h';
    },
    clearInterval: (h) => cleared.push(h),
  };
  // Fire the captured interval callback (the uploader's flush tick) and let its async flush settle.
  const fire = async () => {
    cb?.();
    await Promise.resolve();
    await Promise.resolve();
  };
  return { scheduler, scheduled, cleared, fire };
}

const base = (over: Partial<WirePerformanceOptions> = {}): WirePerformanceOptions => ({
  client: fakeClient().client,
  pageName: '/checkout',
  send: vi.fn(async () => {}),
  scheduler: fakeScheduler().scheduler,
  monitoring: true,
  sampleRate: 1,
  flushIntervalMs: 30_000,
  env: {} as WebVitalsEnv, // no observers/DOM → vitals no-op, but the pageload transaction still starts
  ...over,
});

describe('wirePerformance', () => {
  it('does nothing when monitoring is off', () => {
    const { client, perf } = fakeClient();
    const { scheduler, scheduled } = fakeScheduler();
    expect(wirePerformance(base({ client, scheduler, monitoring: false }))).toBeUndefined();
    expect(perf()).toBeUndefined(); // ext not registered
    expect(scheduled).toHaveLength(0); // uploader not started
  });

  it('skips the pageload transaction when pageload is false (Node — no pageload lifecycle)', () => {
    const { client, perf } = fakeClient();
    const wired = wirePerformance(base({ client, pageload: false }));
    expect(wired).toBeDefined();
    expect(perf()).toBeDefined(); // the extension is still registered (store/controller/uploader)
    expect(perf()?.getActiveSpan()).toBeUndefined(); // but NO pageload transaction was started
  });

  it('threads an injected activeSpanStore into the extension', () => {
    const { client, perf } = fakeClient();
    const activeSpanStore = createSingleSlotActiveSpanStore();
    const wired = wirePerformance(base({ client, pageload: false, activeSpanStore }));
    expect(wired).toBeDefined();
    const txn = perf()?.startTransaction({ name: 'T', operation: 'op' });
    expect(activeSpanStore.get()).toBe(txn); // the controller wrote through the injected store
    txn?.finish();
    expect(activeSpanStore.get()).toBeUndefined();
  });

  it("threads the launch's onError down to the controller's store guard (R-3)", () => {
    const { client, perf } = fakeClient();
    const broken = (): never => {
      throw new Error('custom store broken');
    };
    const onError = vi.fn();
    wirePerformance(
      base({
        client,
        pageload: false,
        activeSpanStore: { get: broken, set: broken, clear: broken },
        onError,
      }),
    );
    perf()?.startTransaction({ name: 'T', operation: 'op' });
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'custom store broken' }),
    );
  });

  it('a client that is no longer launched (KillSdk / stopped) makes the uploader drop its batch and stop ticking', async () => {
    const { client, state } = fakeClient();
    const { scheduler, fire, cleared } = fakeScheduler();
    const send = vi.fn(async () => {});
    const wired = wirePerformance(base({ client, scheduler, send, flushIntervalMs: 5000 }));
    const wire = {
      traceId: 't',
      spanId: 's',
      name: 'n',
      operation: 'o',
      status: 'OK',
      sampled: true,
      startTimestampMs: 1,
      isSnapshot: false,
      spans: [],
    } as TransactionWire;
    wired?.recordTransaction(wire);
    state.launched = false;
    await fire();
    expect(send).not.toHaveBeenCalled();
    expect(cleared.length).toBeGreaterThan(0);
  });

  it('recordTransaction buffers an external (already-finished) transaction into the uploader', async () => {
    const { client } = fakeClient();
    const { scheduler, fire } = fakeScheduler();
    const send = vi.fn(async () => {});
    const wired = wirePerformance(base({ client, scheduler, send, flushIntervalMs: 5000 }));
    const wire = {
      traceId: 't',
      spanId: 's0',
      name: 'consumed',
      operation: 'consumed',
      status: 'OK',
      sampled: true,
      startTimestampMs: 1,
      isSnapshot: false,
      spans: [],
    } as TransactionWire;
    wired?.recordTransaction(wire);
    await fire(); // run the uploader's flush tick
    expect(send).toHaveBeenCalledWith([wire]); // it rode the uploader to `send`, unsampled
  });

  it('flush() delivers what is buffered NOW, without waiting for an interval tick', async () => {
    // The uploader's tick was the only delivery path, so a process that ended between ticks lost
    // everything since the last one. This is the drain the umbrella composes into client.flush()/stop().
    const { client } = fakeClient();
    const { scheduler } = fakeScheduler();
    const send = vi.fn(async () => {});
    const wired = wirePerformance(base({ client, scheduler, send, flushIntervalMs: 5000 }));
    const wire = {
      traceId: 't',
      spanId: 's0',
      name: 'consumed',
      operation: 'consumed',
      status: 'OK',
      sampled: true,
      startTimestampMs: 1,
      isSnapshot: false,
      spans: [],
    } as TransactionWire;
    wired?.recordTransaction(wire);
    expect(send).not.toHaveBeenCalled(); // no tick has fired

    await wired?.flush();

    expect(send).toHaveBeenCalledWith([wire]);
  });

  it('threads sessionId down to the extension: delivered transactions carry session.id', async () => {
    const { client } = fakeClient();
    const send = vi.fn(async (_t: TransactionWire[]) => {});
    const wired = wirePerformance(
      base({ client, send, pageload: false, sessionId: () => 'sess-1' }),
    );
    wired?.recordTransaction({
      traceId: 't',
      spanId: 's0',
      name: 'n',
      operation: 'o',
      status: 'OK',
      sampled: true,
      startTimestampMs: 1,
      isSnapshot: false,
      spans: [],
    } as TransactionWire);
    await wired?.flush();
    expect(send.mock.calls[0]?.[0][0]?.attributes?.['session.id']).toBe('sess-1');
  });

  it('registers ext(performance), starts a pageload transaction, and starts the uploader', () => {
    const { client, perf } = fakeClient();
    const { scheduler, scheduled } = fakeScheduler();
    const wired = wirePerformance(base({ client, scheduler, flushIntervalMs: 5000 }));
    expect(wired).toBeDefined();
    expect(perf()).toBeDefined();
    expect(perf()?.getActiveSpan()).toBeDefined(); // pageload transaction is active
    expect(scheduled).toEqual([{ ms: 5000 }]); // uploader started at the interval
  });

  it('builds the head sampler from sampleRate (0 → the pageload transaction is unsampled)', () => {
    const { client, perf } = fakeClient();
    wirePerformance(base({ client, sampleRate: 0 }));
    expect((perf()?.getActiveSpan() as Transaction).isSampled()).toBe(false);
  });

  it('wires http spans onto the active transaction + reads the backend span from traceresponse', () => {
    const { client, perf } = fakeClient();
    const { source, emit } = fakeNetworkSource();
    wirePerformance(base({ client, networkSource: source }));
    emit('before', netEvent({ id: 'r1', timestamp: 10, method: 'GET', url: 'https://x/a' }));
    emit(
      'complete',
      netEvent({
        id: 'r1',
        timestamp: 50,
        status: 200,
        custom: {
          headers: { traceresponse: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01' },
        },
      } as Partial<NetworkEvent>),
    );
    const wire = serializeTransaction(perf()?.getActiveSpan() as Transaction);
    const httpSpan = wire.spans.find((s) => s.operation === 'http.client');
    expect(httpSpan).toBeDefined();
    // the FE client span records WHICH backend http.server span handled it (read off the return header).
    expect(httpSpan?.attributes?.['bugsee.server_span_id']).toBe('b7ad6b7169203331');
  });

  describe('cross-origin serverTiming (Resource Timing)', () => {
    const ORIGIN = 5_000_000;
    function resourceEnv() {
      const observers: Array<{
        type?: string;
        disconnected: boolean;
        emit: (e: unknown[]) => void;
      }> = [];
      class PO {
        static supportedEntryTypes = ['resource'];
        o = {
          type: undefined as string | undefined,
          disconnected: false,
          emit: (_e: unknown[]) => {},
        };
        constructor(cb: (l: { getEntries(): unknown[] }) => void) {
          this.o.emit = (e) => cb({ getEntries: () => e });
          observers.push(this.o);
        }
        observe(opts: { type: string }) {
          this.o.type = opts.type;
        }
        disconnect() {
          this.o.disconnected = true;
        }
        takeRecords() {
          return [];
        }
      }
      const env = {
        PerformanceObserver: PO,
        performance: { now: () => 5, timeOrigin: ORIGIN, getEntriesByType: () => [] },
        queueMicrotask: (cb: () => void) => cb(),
      } as unknown as WebVitalsEnv;
      return { env, resource: () => observers.find((o) => o.type === 'resource') };
    }
    const entry = {
      name: 'https://api.other.example/items',
      entryType: 'resource',
      initiatorType: 'fetch',
      startTime: 8, // performance.now() is 5 at the call
      duration: 20,
      serverTiming: [
        {
          name: 'traceparent',
          description: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
        },
      ],
    };

    it("stamps the entry's Resource Timing fields on the serialized http.client span (late entry, no render-blocking)", () => {
      const { client, perf } = fakeClient();
      const { source, emit } = fakeNetworkSource();
      const { env, resource } = resourceEnv();
      wirePerformance(base({ client, networkSource: source, env }));
      const T = Date.now();
      emit('before', netEvent({ id: 'r1', timestamp: T, url: 'https://api.other.example/items' }));
      emit('complete', netEvent({ id: 'r1', timestamp: T + 40, status: 200 }));
      const attrs = () =>
        serializeTransaction(perf()?.getActiveSpan() as Transaction).spans.find(
          (s) => s.operation === 'http.client',
        )?.attributes;
      expect(attrs()).not.toHaveProperty('network.protocol.name');
      resource()?.emit([
        {
          ...entry,
          nextHopProtocol: 'h3',
          contentEncoding: 'br',
          renderBlockingStatus: 'non-blocking',
          finalResponseHeadersStart: 18,
        },
      ]);
      expect(attrs()).toMatchObject({
        'network.protocol.name': 'http',
        'network.protocol.version': '3',
        'resource.content_encoding': 'br',
        'resource.final_response_headers_ms': 10,
        'http.status_code': 200,
      });
      expect(attrs()).not.toHaveProperty('resource.render_blocking_status');
    });

    it('stamps the backend span id from the later-published entry on a cross-origin fetch span', () => {
      const { client, perf } = fakeClient();
      const { source, emit } = fakeNetworkSource();
      const { env, resource } = resourceEnv();
      wirePerformance(base({ client, networkSource: source, env }));
      const T = Date.now();
      emit('before', netEvent({ id: 'r1', timestamp: T, url: 'https://api.other.example/items' }));
      emit('complete', netEvent({ id: 'r1', timestamp: T + 40, status: 200 }));
      const spans = () =>
        serializeTransaction(perf()?.getActiveSpan() as Transaction).spans.filter(
          (s) => s.operation === 'http.client',
        );
      expect(spans()[0]?.attributes).not.toHaveProperty('bugsee.server_span_id');
      resource()?.emit([entry]); // the entry shows up after the body finished
      expect(spans()[0]?.attributes?.['bugsee.server_span_id']).toBe('b7ad6b7169203331');
    });

    it('uses the real globals when no env is injected (production path)', () => {
      const created: Array<{ type?: string; disconnected: boolean }> = [];
      class PO {
        static supportedEntryTypes = ['resource'];
        o: { type?: string; disconnected: boolean } = { disconnected: false };
        constructor() {
          created.push(this.o);
        }
        observe(opts: { type: string }) {
          this.o.type = opts.type;
        }
        disconnect() {
          this.o.disconnected = true;
        }
        takeRecords() {
          return [];
        }
      }
      vi.stubGlobal('PerformanceObserver', PO);
      try {
        const { client } = fakeClient();
        const { source } = fakeNetworkSource();
        const { env: _unused, ...noEnv } = base({ client, networkSource: source });
        const stop = wirePerformance(noEnv);
        const resource = created.find((o) => o.type === 'resource');
        expect(resource).toBeDefined();
        stop?.stop();
        expect(resource?.disconnected).toBe(true);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('does not install the resource observer for a non-browser launch (pageload:false)', () => {
      const { client } = fakeClient();
      const { source } = fakeNetworkSource();
      const { env, resource } = resourceEnv();
      wirePerformance(base({ client, networkSource: source, env, pageload: false }));
      expect(resource()).toBeUndefined();
    });

    it('disconnects the resource observer on stop', () => {
      const { client } = fakeClient();
      const { source } = fakeNetworkSource();
      const { env, resource } = resourceEnv();
      const stop = wirePerformance(base({ client, networkSource: source, env }));
      expect(resource()?.disconnected).toBe(false);
      stop?.stop();
      expect(resource()?.disconnected).toBe(true);
    });
  });

  it('opens a `navigation` transaction from the navigation source, stamped + idle-managed (F1c)', () => {
    vi.useFakeTimers();
    try {
      const { client, perf } = fakeClient();
      const nav = fakeNavSource();
      const net = fakeNetworkSource();
      // pageload:false so the active span IS the navigation transaction (no overlapping pageload).
      const wired = wirePerformance(
        base({ client, navigationSource: nav.source, networkSource: net.source, pageload: false }),
      );
      nav.emit({ to: '/users/42', navigationType: 'push', source: 'url' });
      const active = perf()?.getActiveSpan() as Transaction;
      expect(active.getOperation()).toBe('navigation');
      expect(active.getName()).toBe('/users/42');
      expect(active.getAttributes()['nav.source']).toBe('url');
      expect(active.getAttributes()['nav.type']).toBe('push');
      // The networkSource is forwarded into collectNavigations: in-flight activity keeps the navigation alive
      // PAST its idle timeout (defaults 1000ms). Advance near the timeout, fire a request, advance past the
      // ORIGINAL deadline — the nav must still be active (the keepAlive reset it).
      vi.advanceTimersByTime(900);
      net.emit('before', netEvent({ id: 'r1', timestamp: 0, method: 'GET', url: 'https://x/a' }));
      vi.advanceTimersByTime(200); // 1100ms total > the 1000ms idle, but reset at 900 → not yet idle
      expect(perf()?.getActiveSpan()).toBe(active); // still active — undefined here if networkSource weren't forwarded
      wired?.stop(); // tears down the navigation wiring (offNav) without error
    } finally {
      vi.useRealTimers();
    }
  });

  it('opens a `ui.interaction` transaction from the interaction source, idle-managed', () => {
    vi.useFakeTimers();
    try {
      const { client, perf } = fakeClient();
      const interactions = fakeInteractionSource();
      const net = fakeNetworkSource();
      // pageload:false so the active span IS the interaction transaction (no overlapping pageload).
      const wired = wirePerformance(
        base({
          client,
          interactionSource: interactions.source,
          networkSource: net.source,
          pageload: false,
        }),
      );
      interactions.emit({
        interactionType: 'click',
        target: 'button#go',
        duration: 90,
        interactionId: 3,
      });
      const active = perf()?.getActiveSpan() as Transaction;
      expect(active.getOperation()).toBe('ui.interaction');
      expect(active.getName()).toBe('click button#go');
      expect(active.getAttributes()['ui.interaction_type']).toBe('click');
      // The networkSource is forwarded: in-flight activity keeps the interaction alive past its idle timeout.
      vi.advanceTimersByTime(900);
      net.emit('before', netEvent({ id: 'r1', timestamp: 0, method: 'GET', url: 'https://x/a' }));
      vi.advanceTimersByTime(200); // 1100ms total > 1000ms idle, but reset at 900 → not yet idle
      expect(perf()?.getActiveSpan()).toBe(active); // still active — undefined here if not forwarded
      wired?.stop(); // tears down the interaction wiring (offInteractions) without error
    } finally {
      vi.useRealTimers();
    }
  });

  it('two-phase naming: a navigation starts raw-URL, then setRouteName refines the active txn', () => {
    vi.useFakeTimers();
    try {
      const { client, perf } = fakeClient();
      const nav = fakeNavSource();
      const wired = wirePerformance(
        base({ client, navigationSource: nav.source, pageload: false }),
      );
      nav.emit({ to: '/users/42', navigationType: 'push', source: 'url' }); // raw URL
      expect((perf()?.getActiveSpan() as Transaction).getName()).toBe('/users/42');
      perf()?.setRouteName('/users/:id'); // a router adapter resolves the route
      const active = perf()?.getActiveSpan() as Transaction;
      expect(active.getName()).toBe('/users/:id'); // the in-flight navigation was refined in place
      expect(active.getAttributes()['bugsee.name_source']).toBe('route');
      expect(active.getAttributes()['nav.source']).toBe('url'); // detection provenance is untouched
      wired?.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('continues a server-injected trace on the pageload from pageloadContinuation', () => {
    const { client, perf } = fakeClient();
    wirePerformance(
      base({
        client,
        pageloadContinuation: {
          traceId: '0af7651916cd43dd8448eb211c80319c',
          parentSpanId: 'b7ad6b7169203331',
          sampled: true,
        },
      }),
    );
    const active = perf()?.getActiveSpan() as Transaction;
    expect(active.getTraceId()).toBe('0af7651916cd43dd8448eb211c80319c'); // adopted the server trace id
    expect(serializeTransaction(active).parentSpanId).toBe('b7ad6b7169203331'); // pageload is a child of the server span
  });

  it('threads userTiming to the pageload collector: spans only when set', () => {
    const run = (userTiming?: { includeDetail?: boolean }) => {
      const { client, perf } = fakeClient();
      let cb: ((l: { getEntries(): unknown[] }) => void) | undefined;
      class PO {
        static supportedEntryTypes = ['mark'];
        constructor(c: (l: { getEntries(): unknown[] }) => void) {
          cb = c;
        }
        observe() {}
        disconnect() {}
        takeRecords() {
          return [];
        }
      }
      wirePerformance(
        base({
          client,
          ...(userTiming !== undefined ? { userTiming } : {}),
          env: {
            PerformanceObserver: PO as never,
            performance: { timeOrigin: 1000, now: () => 1, getEntriesByType: () => [] } as never,
            queueMicrotask: (f: () => void) => f(),
          } as WebVitalsEnv,
        }),
      );
      cb?.({ getEntries: () => [{ name: 'ready', entryType: 'mark', startTime: 1, duration: 0 }] });
      return serializeTransaction(perf()?.getActiveSpan() as Transaction).spans;
    };
    expect(run({}).map((x) => x.operation)).toEqual(['user_timing.mark']);
    expect(run()).toEqual([]);
  });

  it('threads appVersion/appBuild onto the pageload transaction wire', () => {
    const { client, perf } = fakeClient();
    wirePerformance(base({ client, appVersion: '1.2.3', appBuild: '456' }));
    const wire = serializeTransaction(perf()?.getActiveSpan() as Transaction);
    expect(wire.appVersion).toBe('1.2.3');
    expect(wire.appBuild).toBe('456');
  });

  it('forwards onError to the uploader so a send rejection is routed to the caller', async () => {
    const { client, perf } = fakeClient();
    const { scheduler, fire } = fakeScheduler();
    const onError = vi.fn();
    const boom = new Error('boom');
    const send = vi.fn(async () => {
      throw boom;
    });
    wirePerformance(base({ client, scheduler, send, onError }));
    (perf()?.getActiveSpan() as Transaction).finish(); // buffer the sampled pageload transaction
    await fire(); // drive the uploader's flush tick → send rejects
    expect(send).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(boom);
  });

  it('defaults to the real web-vitals env when none is injected', () => {
    const { client, perf } = fakeClient();
    const options = base({ client });
    options.env = undefined;
    expect(() => wirePerformance(options)).not.toThrow();
    expect(perf()?.getActiveSpan()).toBeDefined(); // pageload transaction still started
  });

  describe('describeNode (LCP element / CLS node attribution)', () => {
    // A PerformanceObserver fake that records instances per observed entry type + a window whose pagehide
    // we can fire; enough to drive LCP + CLS to finalization through the real wiring.
    function vitalsEnv() {
      const observers: { type?: string; cb: (l: { getEntries(): unknown[] }) => void }[] = [];
      class PO {
        static supportedEntryTypes = ['largest-contentful-paint', 'layout-shift'];
        o: (typeof observers)[number];
        constructor(cb: (l: { getEntries(): unknown[] }) => void) {
          this.o = { cb };
          observers.push(this.o);
        }
        observe(opts: { type: string }) {
          this.o.type = opts.type;
        }
        disconnect() {}
        takeRecords() {
          return [];
        }
      }
      const hidden: (() => void)[] = [];
      const env = {
        PerformanceObserver: PO as never,
        performance: { now: () => 0, getEntriesByType: () => [] },
        queueMicrotask: (cb: () => void) => cb(),
        window: {
          addEventListener: (t: string, l: () => void) => {
            if (t === 'pagehide') hidden.push(l);
          },
        } as never,
      } as WebVitalsEnv;
      const emit = (type: string, entries: unknown[]) =>
        observers.find((o) => o.type === type)?.cb({ getEntries: () => entries });
      return {
        env,
        emit,
        hide: () => {
          for (const l of hidden) l();
        },
      };
    }
    const run = (
      opts: {
        describeNode?: (n: unknown) => string | undefined;
        isNodeMasked?: (n: unknown) => boolean;
        envMasked?: (n: unknown) => boolean;
      } = {},
    ) => {
      const { client, perf } = fakeClient();
      const v = vitalsEnv();
      if (opts.envMasked) v.env.isNodeMasked = opts.envMasked;
      wirePerformance(
        base({
          client,
          env: v.env,
          ...(opts.describeNode ? { describeNode: opts.describeNode } : {}),
          ...(opts.isNodeMasked ? { isNodeMasked: opts.isNodeMasked } : {}),
        }),
      );
      v.emit('largest-contentful-paint', [
        {
          name: '',
          entryType: 'largest-contentful-paint',
          startTime: 10,
          duration: 0,
          element: {},
          size: 9,
          url: 'https://x/hero.png',
        },
      ]);
      v.emit('layout-shift', [
        {
          name: '',
          entryType: 'layout-shift',
          startTime: 5,
          duration: 0,
          value: 0.2,
          hadRecentInput: false,
          sources: [{ node: {} }],
        },
      ]);
      const txn = perf()?.getActiveSpan() as Transaction;
      v.hide();
      return serializeTransaction(txn).attributes;
    };

    it('threads isNodeMasked: an unmasked element keeps its url, a masked one loses it', () => {
      expect(run({ isNodeMasked: () => false })).toMatchObject({
        'web_vital.lcp.url': 'https://x/hero.png',
      });
      const masked = run({ isNodeMasked: () => true }) as Record<string, unknown> | undefined;
      expect(masked?.['web_vital.lcp.size']).toBe(9); // the LCP WAS stamped (anchor)
      expect(masked?.['web_vital.lcp.url']).toBeUndefined();
    });

    it('the explicit isNodeMasked option wins over one already on the env', () => {
      const attrs = run({ isNodeMasked: () => true, envMasked: () => false });
      expect((attrs as Record<string, unknown> | undefined)?.['web_vital.lcp.size']).toBe(9);
      expect((attrs as Record<string, unknown> | undefined)?.['web_vital.lcp.url']).toBeUndefined();
    });

    it('threads the injected describer into the vitals: element + shifted node are named', () => {
      const attrs = run({ describeNode: () => 'img#hero' });
      expect(attrs).toMatchObject({
        'web_vital.lcp.element': 'img#hero',
        'web_vital.lcp.size': 9,
        'web_vital.cls.largest_shift_sources': ['img#hero'],
      });
    });

    it('the explicit describeNode option wins over one already on the env', () => {
      const { client, perf } = fakeClient();
      const v = vitalsEnv();
      v.env.describeNode = () => 'from-env';
      wirePerformance(base({ client, env: v.env, describeNode: () => 'from-option' }));
      v.emit('largest-contentful-paint', [
        {
          name: '',
          entryType: 'largest-contentful-paint',
          startTime: 10,
          duration: 0,
          element: {},
        },
      ]);
      const txn = perf()?.getActiveSpan() as Transaction;
      v.hide();
      expect(serializeTransaction(txn).attributes).toMatchObject({
        'web_vital.lcp.element': 'from-option',
      });
    });

    it('without a describer no element is ever named (the SDK never describes a node on its own)', () => {
      const attrs = run();
      expect(
        (attrs as Record<string, unknown> | undefined)?.['web_vital.lcp.element'],
      ).toBeUndefined();
      expect(
        (attrs as Record<string, unknown> | undefined)?.['web_vital.cls.largest_shift_sources'],
      ).toBeUndefined();
      expect(attrs).toMatchObject({
        'web_vital.lcp.size': 9,
        'web_vital.cls.largest_shift_value': 0.2,
      });
    });
  });

  it('stop() disposes the pageload collectors: observers disconnect and a later hide finishes nothing (#535)', () => {
    const disconnected: string[] = [];
    const hide: Array<() => void> = [];
    const pagehide: Array<() => void> = [];
    class PO {
      static supportedEntryTypes = ['longtask'];
      type = '';
      observe(o: { type: string }) {
        this.type = o.type;
      }
      disconnect() {
        disconnected.push(this.type);
      }
      takeRecords() {
        return [];
      }
    }
    const env = {
      PerformanceObserver: PO,
      document: {
        visibilityState: 'hidden',
        addEventListener: (_t: string, l: () => void) => hide.push(l),
        removeEventListener: (_t: string, l: () => void) => {
          const i = hide.indexOf(l);
          if (i >= 0) hide.splice(i, 1);
        },
      },
      window: {
        addEventListener: (_t: string, l: () => void) => pagehide.push(l),
        removeEventListener: (_t: string, l: () => void) => {
          const i = pagehide.indexOf(l);
          if (i >= 0) pagehide.splice(i, 1);
        },
      },
    } as unknown as WebVitalsEnv;
    const { client, perf } = fakeClient();
    const wired = wirePerformance(base({ client, env }));
    const txn = perf()?.getActiveSpan() as Transaction;
    expect(hide.length).toBeGreaterThan(0);
    expect(pagehide.length).toBeGreaterThan(0);
    wired?.stop();
    expect(disconnected).toEqual(['longtask']);
    for (const l of [...hide, ...pagehide]) l(); // a hide after stop(): only still-registered listeners hear it
    expect(serializeTransaction(txn).endTimestampMs).toBeUndefined();
    expect(hide).toHaveLength(0);
    expect(pagehide).toHaveLength(0);
  });

  it('stop() tears down the uploader interval and unsubscribes http spans', () => {
    const { scheduler, cleared } = fakeScheduler();
    const unsubscribed: string[] = [];
    const networkSource = {
      on: (name: string) => () => unsubscribed.push(name),
      onAny: () => () => {},
    } as unknown as NetworkSource;
    const wired = wirePerformance(base({ scheduler, networkSource }));
    wired?.stop();
    expect(cleared).toHaveLength(1); // uploader interval cleared
    expect(unsubscribed).toContain('before'); // http listeners removed
  });
});
