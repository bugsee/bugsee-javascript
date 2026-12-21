import type { EventSubscribable } from '@bugsee/core';
import { type NetworkEvent, type NetworkStage, sanitizeUrl } from '@bugsee/protocol';
import { ObjectEntries } from '@bugsee/util';
import type { ResourceServerTiming } from './resource-server-timing';
import type { RecordedChildSpan, Span } from './span';
import { parseTraceContext, serverTimingTraceContext } from './trace-context';

// Active-APM http instrumentation: subscribe to the network interceptor (the cross-runtime
// fetch/xhr/ws/… source) and turn each completed request into an `http.client` child span on the ACTIVE
// transaction. Correlate by request id: `before` records the start; `complete`/`error`/`abort` records
// the span (with method/url + status). Dropped when no transaction is in flight (the request isn't part
// of a captured trace). The URL is query/fragment-stripped (low cardinality + no PII).

/** The network interceptor's listenable surface (a NetworkEvent per stage). */
export type NetworkSource = EventSubscribable<Record<NetworkStage, NetworkEvent>>;

export interface HttpSpanCollectorDeps {
  source: NetworkSource;
  /** The currently active span/transaction to attach the http span to. */
  getActiveSpan: () => Span | undefined;
  /**
   * Resource Timing matcher: the cross-origin backend span id (`serverTiming`) and the entry's free
   * diagnostic fields for every fetch/XHR span, plus the network-delivery proof that a request with no propagated
   * `traceparent` needs (#579). Optional: absent → a request that propagated a trace id still adopts a verified
   * response-header span id, one that propagated none adopts nothing, and the spans carry no Resource Timing fields. Owned by the collector once passed (disposed on teardown).
   */
  resourceServerTiming?: ResourceServerTiming;
  /** Wall clock for expiring requests still waiting for their entry. Default `Date.now`. */
  now?: () => number;
}

const END_STAGES = ['complete', 'error', 'abort'] as const;

/**
 * the BE→FE RETURN-HEADER reader (the cross-project differentiator). The backend returns its
 * `http.server` span via `traceresponse` and/or `Server-Timing: traceparent;desc="…"`. For an SDK-owned
 * request the response headers are already captured on the `complete` event (`custom.headers`); read the
 * backend span id from them so the FE `http.client` span records which server span handled it — completing
 * the FE↔BE link on the frontend side. The header-NAME match is case-insensitive; prefers `traceresponse`,
 * falls back to `Server-Timing`. The value is VERIFIED before it is adopted (#579): with a propagated `traceparent`
 * its trace id must equal ours (here); with none it is only a CANDIDATE, adopted by `lookupSpan` once Resource
 * Timing proves a network delivery. `Server-Timing` off `response.headers` is same-origin-only (cross-origin its
 * value is readable only via `PerformanceResourceTiming.serverTiming` + TAO — read by `resource-server-timing.ts`,
 * which `finish` consults when the headers gave nothing to verify). No competitor reads this.
 */
function backendSpanIdFromHeaders(
  headers: Record<string, string> | undefined,
  expectedTraceId: string | undefined,
): string | undefined {
  if (headers === undefined) return undefined;
  let traceResponse: string | undefined;
  let serverTiming: string | undefined;
  for (const [key, value] of ObjectEntries(headers)) {
    const lower = key.toLowerCase();
    if (lower === 'traceresponse') traceResponse = value;
    else if (lower === 'server-timing') serverTiming = value;
  }
  // With a propagated trace id, only a header from THIS request's trace counts: a cached/replayed response, a CDN or an unrelated server
  // answers with another trace's ids (#579). A malformed header is ignored; a valid-but-foreign `traceresponse`
  // falls through to the Server-Timing one, which has to pass the same check.
  const fromTrace = (value: string | undefined): string | undefined => {
    const ctx = parseTraceContext(value);
    // `expectedTraceId` undefined = the request propagated none: the caller then requires other evidence (below).
    return ctx !== undefined && (expectedTraceId === undefined || ctx.traceId === expectedTraceId)
      ? ctx.spanId
      : undefined;
  };
  return fromTrace(traceResponse) ?? fromTrace(serverTimingTraceContext(serverTiming));
}

/** The trace id this request carried out (its `traceparent` request header, name matched case-insensitively),
 *  or undefined when it propagated none. The header is the one we (or the app) actually put on the wire:
 *  the interceptors mirror decorator additions into the captured request headers. */
function propagatedTraceId(headers: Record<string, string> | undefined): string | undefined {
  if (headers === undefined) return undefined;
  for (const [key, value] of ObjectEntries(headers)) {
    if (key.toLowerCase() === 'traceparent') return parseTraceContext(value)?.traceId;
  }
  return undefined;
}

// PER-TRANSACTION ceiling on http.client spans (symmetric with the resource/long-task caps in page-load,
// which also reset per transaction): bounds the wire of any one long-lived transaction (e.g. the SPA
// continuous-transaction mode). The collector is created ONCE per session and serves EVERY transaction
// (the pageload + each navigation + each interaction), so the budget must be keyed on the active
// transaction — a single session-wide counter would starve http spans on every transaction after the
// first ~100 requests of the whole session.
const MAX_HTTP_SPANS = 100;

// A fetch() resolves at headers; its Resource Timing entry (and so its serverTiming) is published only once
// the body has been read, which can be arbitrarily later. Spans stay enrichable for this long after the
// request ended, bounded in count.
const SERVER_TIMING_GRACE_MS = 30_000;
const MAX_WAITING = 50;

export function collectHttpSpans(deps: HttpSpanCollectorDeps): () => void {
  // WAVE 3b.4 — the OWNER is bound when the call starts, not looked up when it finishes.
  //
  // `getActiveSpan()` reads the controller's active-transaction slot. On the browser that slot is a
  // process-wide single slot by design; on Node the umbrella launch supplies a request-scoped one
  // so the cross-request misattribution this binding was originally written against — A's
  // database call landing in B's trace because B started last — can no longer happen on that path.
  //
  // DO NOT conclude the start-time binding is now redundant and revert it. Its premise narrowed; its
  // conclusion did not. Resolving the parent at COMPLETION still loses the span outright whenever the
  // call outlives its request's transaction: the finished transaction reads back as absent (the store
  // hides finished entries), so the child attaches to nothing and is DROPPED rather than misattributed.
  // Measured under a request-scoped store: an outgoing call still in flight when its request's
  // transaction finishes vanishes entirely. Binding the owner at the `before` stage is what prevents
  // both the old misattribution and this surviving loss.
  //
  // Binding at the `before` stage is causally right in both worlds: a call belongs to the transaction that
  // was running when it was ISSUED. The repo already guards the identical hazard one line away —
  // `bugsee/src/wire.ts:255-259` gates the trace-propagation decorator on `platform.pageload` for exactly
  // this reason — and that gate was simply missing here.
  const pending = new Map<
    string,
    {
      startTimestampMs: number;
      method: string;
      url: string;
      owner: Span;
      /** The trace id the request propagated; undefined = none, so no backend span can be verified. */
      traceId: string | undefined;
    }
  >();
  // Per-active-transaction recorded count (each transaction gets its own MAX_HTTP_SPANS budget). A
  // WeakMap so finished transactions are GC'd, never leaking entries over a long SPA session.
  const recordedByTxn = new WeakMap<Span, number>();
  const timing = deps.resourceServerTiming;
  const now = deps.now ?? (() => Date.now());
  // Recorded spans still waiting for their Resource Timing entry (for the span id and/or the diagnostic fields; see `needSpan`).
  let waiting: Array<{
    request: { id: string; mechanism: string };
    endMs: number;
    owner: Span;
    handle: RecordedChildSpan;
    /** The span id is still wanted (headers gave none); false when only the diagnostic fields are awaited. */
    needSpan: boolean;
    /** The propagated trace id the awaited span id must belong to (read only while `needSpan`); undefined = the request propagated none. */
    traceId: string | undefined;
    /** The unverified response-header candidate, adopted only once Resource Timing proves a network delivery. */
    headerSpanId: string | undefined;
  }> = [];
  // Expired, or the transaction already finished (its spans were serialized: a late stamp would land on a wire
  // that is never sent again, so stop waiting and release the references).
  const isStale = (t: number, endMs: number, owner: Span): boolean =>
    t - endMs > SERVER_TIMING_GRACE_MS || owner.isFinished();
  const offs: Array<() => void> = [
    deps.source.on('before', (e) => {
      // Noted BEFORE the owner check: a request with no active transaction never becomes a span, but it
      // is still a competitor for same-URL Resource Timing entries.
      // (Only fetch/xhr have Resource Timing entries: ws/sse/beacon traffic must not crowd real competitors out.)
      if (e.mechanism === 'fetch' || e.mechanism === 'xhr') timing?.noteStart(e.id, e.url);
      const owner = deps.getActiveSpan();
      // No transaction when the call was issued → it is not part of any trace. Adopting it at completion
      // would attach it to a transaction that did not make it.
      if (owner === undefined) return;
      pending.set(e.id, {
        startTimestampMs: e.timestamp,
        method: e.method,
        url: e.url,
        owner,
        traceId: propagatedTraceId(e.custom?.headers),
      });
    }),
  ];

  // The span id for one request, or why not yet / never. With a propagated trace id: the entry's `traceparent`
  // must carry it (`match`). Without one (#579): the entry must prove a network delivery (`matchNetwork`), then the
  // id is the response header's, else the entry's own.
  const lookupSpan = (
    t: ResourceServerTiming,
    request: { id: string; mechanism: string },
    traceId: string | undefined,
    headerSpanId: string | undefined,
  ): { status: 'found'; spanId: string } | { status: 'none' } | { status: 'wait' } => {
    if (traceId !== undefined) return t.match(request, traceId);
    const m = t.matchNetwork(request);
    if (m.status !== 'found') return m;
    const spanId = headerSpanId ?? m.spanId;
    return spanId === undefined ? { status: 'none' } : { status: 'found', spanId };
  };

  const finish = (e: NetworkEvent): void => {
    const start = pending.get(e.id);
    if (start === undefined) return; // no matching start (e.g. started before we subscribed)
    pending.delete(e.id);
    const active = start.owner; // the transaction that was running when THIS call was issued
    const recorded = recordedByTxn.get(active) ?? 0;
    if (recorded >= MAX_HTTP_SPANS) return; // this transaction's cap reached → drop the overflow
    recordedByTxn.set(active, recorded + 1);
    // read the backend's http.server span from the response's return headers and stamp it on the
    // FE client span — the FE↔BE link completed on the frontend side.
    // Verified against the trace id the request propagated (#579). With none propagated the header value is only
    // a CANDIDATE: it is adopted once Resource Timing proves a network delivery (`lookupSpan`).
    const traceId = start.traceId;
    const headerSpanId = backendSpanIdFromHeaders(e.custom?.headers, traceId);
    let backendSpanId = traceId === undefined ? undefined : headerSpanId;
    // Ask Resource Timing: for the span id when the headers gave none (usual cross-origin), and always for the
    // entry's diagnostic fields. `wait` = entry not published yet.
    const request = { id: e.id, mechanism: e.mechanism };
    // (with no propagated trace id `backendSpanId` is still undefined here, so the proof is always sought)
    const needSpan = backendSpanId === undefined;
    let awaiting = false;
    let resourceAttributes: Record<string, string | number> = {};
    if (timing !== undefined) {
      if (needSpan) {
        const m = lookupSpan(timing, request, traceId, headerSpanId);
        if (m.status === 'found') backendSpanId = m.spanId;
      }
      // The entry's free diagnostic fields (#496): same matcher, so a wrong entry is never guessed.
      const r = timing.matchResource(request);
      if (r.status === 'found') resourceAttributes = r.attributes;
      else awaiting = r.status === 'wait';
    }
    const handle = active.recordChildSpan('http.client', {
      startTimestampMs: start.startTimestampMs,
      endTimestampMs: e.timestamp,
      // Dropping `?…` removes query secrets but NOT a `user:pass@` credential, which node:http fully
      // supports; the description is uploaded like any other attribute.
      description: `${start.method} ${sanitizeUrl(start.url.replace(/[?#].*$/, ''))}`,
      attributes: {
        ...resourceAttributes,
        'http.method': start.method,
        'http.mechanism': e.mechanism,
        ...(e.status ? { 'http.status_code': e.status } : {}), // 0 = cross-origin opaque → omit
        ...(backendSpanId !== undefined ? { 'bugsee.server_span_id': backendSpanId } : {}),
      },
    });
    // (a span implementation that hands back no handle simply cannot be enriched late)
    if (awaiting && typeof handle?.setAttribute === 'function') {
      const t = now();
      waiting = waiting.filter((w) => !isStale(t, w.endMs, w.owner)); // bounded; stale ones are dropped whenever a new one queues
      waiting.push({
        request,
        endMs: e.timestamp,
        owner: active,
        handle,
        needSpan,
        traceId,
        headerSpanId,
      });
      if (waiting.length > MAX_WAITING) {
        // Prefer dropping a fields-only waiter: a span-id waiter carries the FE<->BE link.
        const fieldsOnly = waiting.findIndex((w) => !w.needSpan);
        waiting.splice(fieldsOnly === -1 ? 0 : fieldsOnly, 1);
      }
    }
  };
  for (const stage of END_STAGES) offs.push(deps.source.on(stage, finish));

  if (timing !== undefined) {
    offs.push(
      timing.onEntries(() => {
        const t = now();
        waiting = waiting.filter(
          ({ request, endMs, owner, handle, needSpan, traceId, headerSpanId }) => {
            if (isStale(t, endMs, owner)) return false;
            const r = timing.matchResource(request);
            if (r.status === 'found') {
              for (const [key, value] of ObjectEntries(r.attributes))
                handle.setAttribute(key, value);
              if (needSpan) {
                const m = lookupSpan(timing, request, traceId, headerSpanId);
                if (m.status === 'found') handle.setAttribute('bugsee.server_span_id', m.spanId);
              }
            }
            return r.status === 'wait';
          },
        );
      }),
    );
  }

  return () => {
    for (const off of offs) off();
    timing?.dispose();
    waiting = []; // release the owner transactions/handles held for late enrichment
    pending.clear(); // drop any still-in-flight starts (a hung request never delivers an END stage)
  };
}
