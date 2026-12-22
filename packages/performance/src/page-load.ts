import { sanitizeLocationUrl } from '@bugsee/protocol';
import { MathRound, NumberIsFinite, ObjectAssign, resolveTimeOrigin } from '@bugsee/util';
import type { PerformanceApi } from './controller';
import { createInpLoafLink } from './inp-loaf-link';
import { collectLongAnimationFrames } from './long-animation-frames';
import { type ResourceFieldsEntry, resourceTimingFields } from './resource-fields';
import type { Span } from './span';
import { collectUserTiming, type UserTimingOptions } from './user-timing';
import { type ClsAttribution, onCLS } from './web-vitals/cls';
import type { PerformanceEntryLike, WebVitalsEnv } from './web-vitals/env';
import { onFCP } from './web-vitals/fcp';
import { onINP } from './web-vitals/inp';
import { inpProcessingWindow, inpSubParts } from './web-vitals/interaction-timing';
import { type LcpAttribution, onLCP } from './web-vitals/lcp';
import type { Metric } from './web-vitals/metric';
import { getNavigationEntry, type NavigationTimingLike } from './web-vitals/navigation';
import { observe, onHidden } from './web-vitals/observe';
import { onTTFB } from './web-vitals/ttfb';

// Navigation-timing breakdown (Sentry browser.* / Datadog view.* parity) → `nav.<phase>_ms` attributes
// on the pageload transaction. A phase is skipped when its start or end is missing/zero (a cache hit or
// redirect leaves them 0; secureConnectionStart is 0 with no TLS; responseEnd is 0 while the HTML is
// still streaming), so we never emit a bogus or negative duration.
export function collectNavigationTiming(env: WebVitalsEnv, transaction: Span): void {
  const nav = getNavigationEntry(env);
  if (nav === undefined) return;
  const phase = (key: string, start: number | undefined, end: number | undefined): void => {
    if (start && end && end >= start) {
      transaction.setAttribute(`nav.${key}_ms`, MathRound(end - start));
    }
  };
  phase('redirect', nav.redirectStart, nav.redirectEnd);
  phase('dns', nav.domainLookupStart, nav.domainLookupEnd);
  phase('connect', nav.connectStart, nav.connectEnd);
  phase('tls', nav.secureConnectionStart, nav.connectEnd); // secureConnectionStart 0 → no TLS → skipped
  phase('request', nav.requestStart, nav.responseStart);
  phase('response', nav.responseStart, nav.responseEnd); // responseEnd 0 while streaming → skipped
  const milestone = (key: string, value: number | undefined): void => {
    if (value) transaction.setAttribute(`nav.${key}_ms`, MathRound(value));
  };
  milestone('dom_interactive', nav.domInteractive);
  milestone('dom_content_loaded', nav.domContentLoadedEventEnd);
  milestone('load', nav.loadEventEnd);
  collectNavigationConfidence(nav, transaction);
}

// PerformanceNavigationTiming.confidence (Chromium 145+; spec: Navigation Timing L2 §3.3.2) →
// `nav.confidence` ('high'|'low') + `nav.confidence_randomized_trigger_rate` ([0,1)). Both or neither: the
// rate is what a consumer needs to debias aggregates (the spec's per-record weighting), so the SDK reports
// the raw pair and computes nothing. Null/absent/malformed or a throwing host getter → omitted.
function collectNavigationConfidence(nav: NavigationTimingLike, transaction: Span): void {
  try {
    // optional chaining covers null/undefined/primitive `confidence` (no own `.value` → rejected below)
    const value = nav.confidence?.value;
    const rate = nav.confidence?.randomizedTriggerRate;
    if (value !== 'high' && value !== 'low') return;
    if (typeof rate !== 'number' || !NumberIsFinite(rate) || rate < 0 || rate >= 1) return;
    transaction.setAttribute('nav.confidence', value);
    transaction.setAttribute('nav.confidence_randomized_trigger_rate', rate);
  } catch {
    // hostile/exotic host object: confidence is best-effort
  }
}

// Resource timing → one `resource.<initiatorType>` child span per asset (Sentry resource.* parity).
// Rakes: skip fetch/xhr (those are covered by the http-span instrumentation, avoiding duplicates);
// normalize the URL (strip query/fragment + collapse data:/blob:) so it is low-cardinality + PII-free;
// omit a 0 status (cross-origin opaque); cap the count so a resource-heavy page can't bloat the bundle.
const MAX_RESOURCE_SPANS = 100;
const SKIP_INITIATORS = new Set(['fetch', 'xmlhttprequest']);

interface ResourceTimingLike extends PerformanceEntryLike, ResourceFieldsEntry {
  readonly initiatorType?: string;
  readonly transferSize?: number;
  readonly encodedBodySize?: number;
  readonly decodedBodySize?: number;
  readonly responseStatus?: unknown;
}

const normalizeResourceUrl = (url: string): string => {
  if (url.startsWith('data:') || url.startsWith('blob:')) {
    return `${url.slice(0, url.indexOf(':') + 1)}…`; // collapse the (huge) inline payload
  }
  // Strip query + fragment, then redact what is left in the path (a `;jsessionid=` matrix segment, a token shape).
  return sanitizeLocationUrl(url.replace(/[?#].*$/, ''));
};

const resourceAttributes = (r: ResourceTimingLike): Record<string, unknown> => {
  const attrs: Record<string, unknown> = resourceTimingFields(r); // #496 free diagnostic fields
  if (typeof r.responseStatus === 'number' && r.responseStatus > 0)
    attrs['http.status_code'] = r.responseStatus; // 0 = cross-origin opaque → omit
  if (r.transferSize) attrs['http.transfer_size'] = r.transferSize;
  if (r.encodedBodySize) attrs['http.encoded_body_size'] = r.encodedBodySize;
  if (r.decodedBodySize) attrs['http.decoded_body_size'] = r.decodedBodySize;
  return attrs;
};

// Long tasks (main-thread blocks >50ms) → one `ui.long-task` span each, observed live across the page
// load (recordChildSpan creates an INDEPENDENT span, so — unlike Sentry's startAndEndSpan — a long task
// can never back-date the transaction; the classic back-dating rake is structurally avoided here). The
// longtask startTime is timeOrigin-relative, so it is always within the page load. Capped for safety.
const MAX_LONGTASK_SPANS = 50;

export function collectLongTasks(env: WebVitalsEnv, transaction: Span): () => void {
  // Not `?? 0`: these spans nest as children of `transaction`, whose OWN start time is a real epoch value
  // (the controller's `Clock.wallNow()`), so an unusable `timeOrigin` cannot be allowed to silently stamp
  // a child ~1970 (or NaN) inside it. `resolveTimeOrigin` (@bugsee/util) screens NaN/Infinity/a non-number
  // (all pass `?? 0` unharmed — only `null`/`undefined` don't) and a literal 0 (no spec-compliant host
  // anchors its clock at the Unix epoch), reconstructing a usable origin from a live wall-clock reading
  // when the host's own is unusable.
  const timeOrigin = resolveTimeOrigin(env.performance);
  let count = 0;
  const observer = observe(env, 'longtask', (entries) => {
    for (const e of entries) {
      if (count >= MAX_LONGTASK_SPANS) return;
      count += 1;
      transaction.recordChildSpan('ui.long-task', {
        startTimestampMs: timeOrigin + e.startTime,
        endTimestampMs: timeOrigin + e.startTime + e.duration,
        ...(e.name ? { description: e.name } : {}), // the long-task attribution (self / same-origin / …)
      });
    }
  });
  return () => observer?.disconnect();
}

export function collectResourceTiming(env: WebVitalsEnv, transaction: Span): void {
  const resources = (env.performance?.getEntriesByType('resource') ?? []) as ResourceTimingLike[];
  // See `collectLongTasks` above for why `?? 0` is wrong here too — same nesting-under-a-real-epoch-
  // transaction reasoning.
  const timeOrigin = resolveTimeOrigin(env.performance);
  let count = 0;
  for (const r of resources) {
    if (count >= MAX_RESOURCE_SPANS) break;
    const initiatorType = r.initiatorType ?? 'other';
    if (SKIP_INITIATORS.has(initiatorType)) continue; // deduped by the http-span instrumentation
    count += 1;
    transaction.recordChildSpan(`resource.${initiatorType}`, {
      startTimestampMs: timeOrigin + r.startTime,
      endTimestampMs: timeOrigin + r.startTime + r.duration,
      description: normalizeResourceUrl(r.name),
      attributes: resourceAttributes(r),
    });
  }
}

// Collect the five Core Web Vitals into a single `pageload` transaction (the Sentry/Datadog page-load
// model). Each metric, as it reports, stamps `web_vital.<name>.value` + `.rating` attributes on the
// transaction; the transaction finishes when the page is hidden (after LCP/CLS/INP have finalized — the
// vital onHidden listeners are registered before this one, so they run first). The finished transaction
// is buffered by the controller for delivery (bundle / continuous upload).

// LCP / CLS attribution as `web_vital.*` attributes (scalars, ms rounded; the CLS sources a string list,
// flattened at the wire). Stamped on EVERY report: a field the current candidate lacks is written as
// `undefined` (dropped at serialization) so it clears an earlier candidate's value instead of leaving a
// `url` / `element` / `sources` next to a `value` that belongs to another candidate.
const ms = (value: number | undefined): number | undefined =>
  value === undefined ? undefined : MathRound(value);

/** @internal exported for tests. */
export function stampLcpAttribution(transaction: Span, a: LcpAttribution): void {
  transaction.setAttribute('web_vital.lcp.element', a.element);
  transaction.setAttribute('web_vital.lcp.url', a.url);
  transaction.setAttribute('web_vital.lcp.size', a.size);
  transaction.setAttribute('web_vital.lcp.ttfb_ms', ms(a.timeToFirstByte));
  transaction.setAttribute('web_vital.lcp.resource_load_delay_ms', ms(a.resourceLoadDelay));
  transaction.setAttribute('web_vital.lcp.resource_load_time_ms', ms(a.resourceLoadDuration));
  transaction.setAttribute('web_vital.lcp.render_delay_ms', ms(a.elementRenderDelay));
}

/** @internal exported for tests. */
export function stampClsAttribution(transaction: Span, a: ClsAttribution): void {
  transaction.setAttribute('web_vital.cls.largest_shift_value', a.largestShiftValue);
  transaction.setAttribute('web_vital.cls.largest_shift_time_ms', ms(a.largestShiftTime));
  // Chromium only (LayoutShiftAttribution) and only with a describer: otherwise there is nothing to name.
  transaction.setAttribute(
    'web_vital.cls.largest_shift_sources',
    a.largestShiftSources.length > 0 ? a.largestShiftSources : undefined,
  );
}

export interface PageLoadVitalsOptions {
  /** The page name (URL / route) used as the transaction name. */
  name: string;
  /** Continue a server-injected trace (the `<meta name="traceparent">` pageload continuation) — the
   *  pageload adopts this trace id + becomes a child of the server span, so SSR and the client are one trace. */
  continuation?: { traceId: string; parentSpanId?: string; sampled?: boolean };
  /** App User Timing marks/measures as spans. Omitted/false → off. */
  userTiming?: UserTimingOptions | false;
}

export function collectPageLoadVitals(
  env: WebVitalsEnv,
  api: PerformanceApi,
  options: PageLoadVitalsOptions,
): PageLoadHandle {
  const transaction = api.startTransaction({
    name: options.name,
    operation: 'pageload',
    ...(options.continuation !== undefined ? { continuation: options.continuation } : {}),
  });
  const stamp =
    (key: string) =>
    (metric: Metric): void => {
      transaction.setAttribute(`web_vital.${key}.value`, metric.value);
      transaction.setAttribute(`web_vital.${key}.rating`, metric.rating);
    };
  const offs: Array<() => void> = [];
  offs.push(onTTFB(env, stamp('ttfb')));
  offs.push(onFCP(env, stamp('fcp')));
  const forceFinal: Array<() => void> = []; // LCP/CLS only report final on a stop event / hide: a client.stop() forces them
  const offLcp = onLCP(env, (metric, attribution) => {
    stamp('lcp')(metric);
    if (attribution !== undefined) stampLcpAttribution(transaction, attribution);
  });
  const offCls = onCLS(env, (metric, attribution) => {
    stamp('cls')(metric);
    if (attribution !== undefined) stampClsAttribution(transaction, attribution);
  });
  offs.push(offLcp, offCls);
  for (const off of [offLcp, offCls]) if (off.finalize !== undefined) forceFinal.push(off.finalize);
  // The LoAF scripts that blocked the INP interaction (matched by processing window; either side may arrive first).
  const inpLoaf = createInpLoafLink((scripts) =>
    transaction.setAttribute('web_vital.inp.loaf_scripts', scripts),
  );
  let inpEntries: readonly PerformanceEntryLike[] | undefined;
  // Re-derived from the CURRENT entries (the array keeps growing after the value last changed) at every report and
  // once more at finalize, so the split + match window never lag the entries.
  const stampInpDerived = (): void => {
    if (inpEntries === undefined) return;
    // INP sub-parts across the interaction's entries; `undefined` (engine gave no processing timestamps) clears a
    // stale earlier split (undefined attributes are dropped at serialization).
    const parts = inpSubParts(inpEntries);
    transaction.setAttribute('web_vital.inp.input_delay', parts?.inputDelay);
    transaction.setAttribute('web_vital.inp.processing_duration', parts?.processingDuration);
    transaction.setAttribute('web_vital.inp.presentation_delay', parts?.presentationDelay);
    inpLoaf.setInteraction(inpProcessingWindow(inpEntries));
  };
  offs.push(
    onINP(
      env,
      (metric) => {
        stamp('inp')(metric);
        inpEntries = metric.entries;
        stampInpDerived();
      },
      { reportAllChanges: true }, // live, so the link is made while the frames are still in the ring
    ),
  );
  offs.push(collectLongTasks(env, transaction)); // observed live across the load (records as they arrive)
  let finalized = false;
  let started = false; // finalize() ran (or is running): the once-only guard
  let onFinalized: (() => void) | undefined;
  // Chromium LoAF script attribution (self-skips elsewhere); returns false once finalized, ending per-frame work.
  const flushLoaf = collectLongAnimationFrames(env, transaction, (frame) => {
    if (finalized) return false;
    inpLoaf.addFrame(frame);
    return true;
  });
  offs.push(flushLoaf.dispose);
  const stopUserTiming =
    options.userTiming !== undefined && options.userTiming !== false
      ? collectUserTiming(env, transaction, options.userTiming)
      : undefined;
  // Finalize ONCE, whichever comes first: the page hiding (hidden fires for both visibilitychange +
  // pagehide) or `client.stop()` ({@link PageLoadHandle.finalizeForStop}). Collects navigation + resource
  // timing then finishes — registered after the vital onHidden listeners, so LCP/CLS/INP report final first.
  const finalize = (stoppedBySdk: boolean): boolean => {
    if (started) return false;
    started = true;
    try {
      // The marker first: whatever a host API throws below, a partial transaction is never mistaken for a final one.
      // Android parity (UIPerformanceProvider.terminateBringup): `terminated_early=true` + `termination_reason`.
      if (stoppedBySdk) {
        transaction.setAttribute(TERMINATED_EARLY_ATTRIBUTE, true);
        transaction.setAttribute(TERMINATION_REASON_ATTRIBUTE, STOP_TERMINATION_REASON);
      }
      if (stoppedBySdk) for (const force of forceFinal) force();
      flushLoaf();
      stampInpDerived();
      stopUserTiming?.();
      collectNavigationTiming(env, transaction);
      collectResourceTiming(env, transaction);
    } finally {
      // Whatever a host API threw above, the transaction is finished (with what was collected), never lost.
      finalized = true;
      transaction.finish();
      onFinalized?.();
    }
    return true;
  };
  offs.push(onHidden(env, () => void finalize(false)));
  // Teardown (client.stop()): disconnect every observer and drop the hide listeners, so a stopped client
  // records nothing more and a later hide cannot finish a stale pageload transaction.
  const teardown = (): void => {
    for (const off of offs) off();
    stopUserTiming?.();
  };
  return ObjectAssign(teardown, {
    isInFlight: () => !started,
    isSampled: () => transaction.isSampled(),
    finalizeForStop: () => finalize(true),
    onFinalized: (callback: () => void) => {
      onFinalized = callback;
    },
  });
}

/** Android's `terminated_early` / `termination_reason` transaction attributes (UIPerformanceProvider). */
export const TERMINATED_EARLY_ATTRIBUTE = 'terminated_early';
export const TERMINATION_REASON_ATTRIBUTE = 'termination_reason';
/** `termination_reason` of a pageload that `client.stop()` finalized before the page was hidden. */
export const STOP_TERMINATION_REASON = 'shutdown';

/** The pageload collector's teardown, plus the stop-time finalize seam. */
export type PageLoadHandle = (() => void) & {
  /** True until the transaction was finalized (page hidden, or {@link finalizeForStop}). */
  isInFlight(): boolean;
  /** Whether the transaction is sampled (an unsampled one is never sent, so stop() has nothing to wait for). */
  isSampled(): boolean;
  /** Finalize the in-flight transaction with the values so far, marked as terminated early. Idempotent:
   *  false (and nothing done) when it was already finalized by the page hide or an earlier call. */
  finalizeForStop(): boolean;
  /** Call `callback` once the transaction is finalized by ANY path (the page hide included). One slot. */
  onFinalized(callback: () => void): void;
};
