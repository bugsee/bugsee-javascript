import { MathAbs, MathMax, NumberIsFinite } from '@bugsee/util';
import { type ResourceFieldsEntry, resourceTimingFields } from './resource-fields';
import { parseTraceContext } from './trace-context';
import type { PerformanceEntryLike, WebVitalsEnv } from './web-vitals/env';
import { observe } from './web-vitals/observe';

// Cross-origin BE->FE span link, passive path. `Server-Timing` off a fetch/XHR response header is readable
// only same-origin; cross-origin it is exposed solely through `PerformanceResourceTiming.serverTiming`
// (and only when the backend sends `Timing-Allow-Origin`). This module watches `resource` entries and
// answers, for one captured fetch/XHR request, "which backend span id did the server report for THIS
// request?" (`match`) and "what are THIS request's diagnostic fields?" (`matchResource`, #496) — or says it
// cannot know. It never guesses:
//
//   * the Resource Timing entry carries no request id, so it is matched on (normalized URL, initiator type,
//     start-time window). If more than one request could own an entry, or an entry could belong to more
//     than one request, NOTHING is attached (`none`) — a wrong server span id is worse than a missing one.
//   * ONE clock: the request start is read off `performance.now()` at `noteStart` (the network `before`
//     listener: for fetch it runs right AFTER the real call, for XHR right BEFORE `send`; a slow `before`
//     path, e.g. reading a large request body, skews the noted start in that direction), the same monotonic
//     origin as `entry.startTime`. The wall clock
//     (`Date.now`) is never compared with an entry: it drifts from the monotonic clock on sleep/NTP steps.
//   * KNOWN LIMIT: a same-URL request the SDK never saw (a fetch reference captured before launch, an
//     untouched internal request) cannot be a competitor, so within the window it could lend its span id to
//     a tracked request. Only same-URL requests within ~50 ms of each other are exposed. The same holds for a
//     tracked request whose `before` listener was delayed (see above): it can be noted too late to count as a
//     competitor, and may then lend its id to a neighbour. Delays of that size need a large request body.
//   * Not detectable either: a 304 whose revalidation carried no Server-Timing, or a shared cache/CDN
//     replaying an earlier response's `Server-Timing` over the network (transferSize > 0). With a propagated
//     trace id the caller's trace-id check catches the replay; without one only `matchNetwork` guards.
//   * requests with no active transaction are still noted (`noteStart`): they are real competitors for the
//     same entries even though they never become spans.
//   * a fetch() promise resolves at HEADERS, before the body finishes; the Resource Timing entry is only
//     published after the body ends. So the answer is often `wait`, and the caller re-asks when
//     `onEntries` fires.

/** The slice of PerformanceResourceTiming this module reads. */
export interface ResourceEntryLike extends PerformanceEntryLike, ResourceFieldsEntry {
  readonly initiatorType?: string;
  readonly transferSize?: number;
  readonly serverTiming?: ReadonlyArray<{
    readonly name: string;
    readonly description?: string;
    readonly duration?: number;
  }>;
}

export type ServerTimingMatch =
  | { status: 'found'; spanId: string }
  | { status: 'none' }
  | { status: 'wait' };

/** The matched entry's free Resource Timing fields as span attributes (#496), or why there are none (yet). */
export type ResourceFieldsMatch =
  | { status: 'found'; attributes: Record<string, string | number> }
  | { status: 'none' }
  | { status: 'wait' };

export interface ResourceMatchRequest {
  /** The id given to `noteStart` (which also fixed the URL and start time matched on). */
  id: string;
  /** The network mechanism; only `fetch` and `xhr` have Resource Timing entries to pair with. */
  mechanism: string;
}

export interface ResourceServerTiming {
  /** Register a request the moment it is issued (whether or not it will become a span). */
  noteStart(id: string, url: string): void;
  /** The span id is returned only when the entry's `traceparent` carries `expectedTraceId` (the trace the request
   *  propagated); a foreign trace (replayed/cached/CDN response) or an undefined expectation answers `none`. */
  match(request: ResourceMatchRequest, expectedTraceId: string): ServerTimingMatch;
  /** For a request that propagated NO `traceparent` (nothing to verify a trace id against, #579): the entry as
   *  evidence that the response came over the network, not from a cache. `found` only when the entry is
   *  unambiguous, has `transferSize > 0` and no `deliveryType: 'cache'` (checked only where the browser provides
   *  it); `spanId` is the entry's own `traceparent` span id, when it advertises exactly one. A missing
   *  `transferSize` is no proof. A shared cache/CDN replaying over the network, a 304 revalidation and a
   *  service-worker response still pass: the weaker guarantee. */
  matchNetwork(
    request: ResourceMatchRequest,
  ): { status: 'found'; spanId: string | undefined } | { status: 'none' } | { status: 'wait' };
  /** Same matching (and same refusal to guess) as `match`, answering with the entry's diagnostic fields. */
  matchResource(request: ResourceMatchRequest): ResourceFieldsMatch;
  /** Called after each batch of new resource entries; returns an unsubscribe. */
  onEntries(listener: () => void): () => void;
  dispose(): void;
}

export interface ResourceServerTimingOptions {
  /** Base for resolving a relative request URL. Default `document.baseURI`, else `location.href`. */
  baseUrl?: string;
}

// Entry startTime vs the `performance.now()` read at the call: same clock, so only call-to-fetch latency.
const WINDOW_MS = 50;
// Two same-URL requests whose starts are this close (inclusive: their match windows touch) cannot be told
// apart by time alone.
const AMBIGUOUS_GAP_MS = WINDOW_MS * 2;
const MAX_ENTRIES = 200;
const MAX_STARTS = 256;

const INITIATOR_FOR_MECHANISM: Readonly<Record<string, string>> = {
  fetch: 'fetch',
  xhr: 'xmlhttprequest',
};

/** Absolute, fragment-free URL (query kept: it is part of the resource name), or undefined. */
function normalizeUrl(url: string, base: string | undefined): string | undefined {
  try {
    const URLCtor = (
      globalThis as unknown as {
        URL?: new (u: string, b?: string) => { hash: string; href: string };
      }
    ).URL;
    if (URLCtor === undefined) return undefined;
    const parsed = base === undefined || base === '' ? new URLCtor(url) : new URLCtor(url, base);
    parsed.hash = '';
    return parsed.href;
  } catch {
    return undefined;
  }
}

interface Stored {
  name: string;
  initiatorType: string;
  /** `entry.startTime` (ms on the page's monotonic clock). */
  startTime: number;
  /** The backend span id; undefined when absent/invalid/ambiguous (the entry still counts as a candidate). */
  spanId: string | undefined;
  /** The trace id of that same `traceparent` metric. */
  traceId: string | undefined;
  /** The entry proves a network delivery: `transferSize > 0` and not `deliveryType: 'cache'`. */
  network: boolean;
  /** Free diagnostic fields (protocol, delivery type, …) as span attributes. */
  fields: Record<string, string | number>;
}

const NO_CONTEXT = { spanId: undefined, traceId: undefined } as const;

/** The single valid backend trace context advertised by the entry's `traceparent` metric, if exactly one. */
function readTraceContext(entry: ResourceEntryLike): {
  spanId: string | undefined;
  traceId: string | undefined;
} {
  let ids: Array<{ traceId: string; spanId: string } | undefined>;
  try {
    const timings = entry.serverTiming;
    if (timings === undefined) return NO_CONTEXT;
    ids = [];
    for (const t of timings) {
      if (typeof t.name === 'string' && t.name.toLowerCase() === 'traceparent') {
        ids.push(parseTraceContext(t.description));
      }
    }
  } catch {
    return NO_CONTEXT;
  }
  if (ids.length !== 1) return NO_CONTEXT; // none, or several claims on one response
  return { spanId: ids[0]?.spanId, traceId: ids[0]?.traceId };
}

/** Served from the local HTTP cache: with Timing-Allow-Origin (which serverTiming needs) a network response has
 *  a non-zero transferSize (headers alone count), so 0 means the stored copy, whose Server-Timing is the FIRST
 *  request's. Its span id would belong to another request: never trusted. (Not detectable: a 304 whose
 *  revalidation carried no Server-Timing, or a shared cache/CDN replaying an earlier response.) */
function isCacheHit(entry: ResourceEntryLike): boolean {
  try {
    return entry.transferSize === 0;
  } catch {
    return true; // a host whose getter throws: its span id is not trusted
  }
}

/** Positive evidence of a network delivery (see `matchNetwork`): a missing `transferSize` is none, and
 *  `deliveryType` is an extra reject only where the browser provides it (Chromium). */
function isNetworkDelivery(entry: ResourceEntryLike): boolean {
  try {
    const size = entry.transferSize;
    return typeof size === 'number' && size > 0 && entry.deliveryType !== 'cache';
  } catch {
    return false;
  }
}

function readFields(entry: ResourceEntryLike): Record<string, string | number> {
  try {
    // fetch/xhr are never render-blocking: the field would be a constant 'non-blocking' on every http span
    const { 'resource.render_blocking_status': _unused, ...fields } = resourceTimingFields(entry);
    return fields;
  } catch {
    return {}; // a host whose entry getters throw still gets its span id
  }
}

function defaultBase(): string | undefined {
  try {
    const g = globalThis as unknown as {
      document?: { baseURI?: string };
      location?: { href?: string };
    };
    return g.document?.baseURI ?? g.location?.href;
  } catch {
    return undefined;
  }
}

export function createResourceServerTiming(
  env: WebVitalsEnv,
  options: ResourceServerTimingOptions,
): ResourceServerTiming | undefined {
  const entries: Stored[] = [];
  const starts: Array<{ id: string; url: string; startTime: number }> = [];
  const listeners = new Set<() => void>();
  // High-water start times of EVICTED ring slots: an evicted request/entry may have been the competitor that
  // made a match ambiguous, so anything near it is treated as ambiguous too (never a wrong id from a full ring).
  let evictedStart = -Infinity;
  let evictedEntry = -Infinity;

  const ingest = (list: PerformanceEntryLike[]): number => {
    let added = 0;
    for (const raw of list as ResourceEntryLike[]) {
      const initiatorType = raw.initiatorType;
      if (initiatorType !== 'fetch' && initiatorType !== 'xmlhttprequest') continue;
      if (typeof raw.name !== 'string' || !NumberIsFinite(raw.startTime)) continue;
      const name = normalizeUrl(raw.name, undefined);
      if (name === undefined) continue;
      entries.push({
        name,
        initiatorType,
        startTime: raw.startTime,
        ...(isCacheHit(raw) ? NO_CONTEXT : readTraceContext(raw)),
        network: isNetworkDelivery(raw),
        fields: readFields(raw),
      });
      added += 1;
      if (entries.length > MAX_ENTRIES) {
        evictedEntry = MathMax(evictedEntry, (entries.shift() as Stored).startTime);
      }
    }
    return added;
  };

  const notify = (): void => {
    for (const listener of [...listeners]) listener();
  };
  const observer = observe(env, 'resource', (list) => {
    if (ingest(list) > 0) notify(); // an img/script/css-only batch changes nothing for waiting requests
  });
  if (observer === undefined) return undefined;

  const find = (
    request: ResourceMatchRequest,
  ):
    | { status: 'none' }
    | { status: 'wait' }
    | { status: 'found'; entry: Stored; competing: boolean } => {
    const initiator = INITIATOR_FOR_MECHANISM[request.mechanism];
    const own = starts.find((s) => s.id === request.id);
    if (initiator === undefined || own === undefined) return { status: 'none' };
    // Entries queued but not yet delivered to the observer callback (a body that just finished): pull them
    // in synchronously so a fast response is matched at once.
    try {
      // Draining takes them from the observer's own callback, so other waiting requests are told via a
      // deferred notify (deferred: we may be running inside a listener).
      if (ingest(observer.takeRecords()) > 0) {
        (env.queueMicrotask ?? ((cb: () => void) => void Promise.resolve().then(cb)))(notify);
      }
    } catch {
      // a host that throws from takeRecords simply gets the callback-delivered entries
    }
    const candidates = entries.filter(
      (e) =>
        e.name === own.url &&
        e.initiatorType === initiator &&
        MathAbs(e.startTime - own.startTime) <= WINDOW_MS,
    );
    // A slot evicted from either ring near this request could have been a second candidate/competitor.
    if (
      own.startTime - evictedEntry <= WINDOW_MS ||
      own.startTime - evictedStart <= AMBIGUOUS_GAP_MS
    ) {
      return { status: 'none' };
    }
    if (candidates.length === 0) return { status: 'wait' };
    if (candidates.length > 1) return { status: 'none' };
    const competing = starts.some(
      (s) =>
        s !== own && s.url === own.url && MathAbs(s.startTime - own.startTime) <= AMBIGUOUS_GAP_MS,
    );
    return { status: 'found', entry: candidates[0] as Stored, competing };
  };

  return {
    noteStart(id, url) {
      // The base is read per call: a SPA navigation changes it, and the browser resolves against the CURRENT one.
      const normalized = normalizeUrl(url, options.baseUrl ?? defaultBase());
      const startTime = env.performance?.now();
      if (normalized === undefined || startTime === undefined || !NumberIsFinite(startTime)) return;
      starts.push({ id, url: normalized, startTime });
      if (starts.length > MAX_STARTS) {
        evictedStart = MathMax(evictedStart, (starts.shift() as { startTime: number }).startTime);
      }
    },
    match(request, expectedTraceId) {
      const found = find(request);
      if (found.status !== 'found') return found;
      const { spanId, traceId } = found.entry;
      // (`traceId` is defined whenever `spanId` is, so an undefined expectation can never equal it)
      if (found.competing || spanId === undefined || traceId !== expectedTraceId) {
        return { status: 'none' };
      }
      return { status: 'found', spanId };
    },
    matchNetwork(request) {
      const found = find(request);
      if (found.status !== 'found') return found;
      if (found.competing || !found.entry.network) return { status: 'none' };
      return { status: 'found', spanId: found.entry.spanId };
    },
    matchResource(request) {
      const found = find(request);
      if (found.status !== 'found') return found;
      if (found.competing) return { status: 'none' };
      return { status: 'found', attributes: found.entry.fields };
    },
    onEntries(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose() {
      observer.disconnect();
      listeners.clear();
    },
  };
}
