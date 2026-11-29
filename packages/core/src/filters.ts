import type { NetworkEvent } from '@bugsee/protocol';
import { serviceToken } from '@bugsee/service';
import type { Breadcrumb, LogEvent } from './events';
import type { ReportingRequest } from './reporting';

// Redaction filters (Android EventFilter<T>) — the per-event transform/veto
// layer, distinct from the observe-only interceptor subscriptions. The user supplies a function the
// capture pipeline runs on each event to mutate it or DROP it (return null) before it is buffered.
// This is the first real SERVICE in the internal container (the `filters` service): the Client (facade)
// sets the filters; the capture pipeline reads the same store via the container (getFilters). Lives in
// this leaf module so the carrier/client/capture can reference the types cycle-free.

/** A capture filter: mutate the event (or return a new one) to keep it, or return null to DROP it. */
export type NetworkEventFilter = (event: NetworkEvent) => NetworkEvent | null;
export type LogEventFilter = (event: LogEvent) => LogEvent | null;
export type BreadcrumbFilter = (breadcrumb: Breadcrumb) => Breadcrumb | null;

/**
 * A performance span as a filter sees it — STRUCTURAL, because `@bugsee/performance` sits above core
 * and its `SpanWire` (and the transaction root, projected) satisfies this shape.
 *
 * This exists because consumed OpenTelemetry spans reach the SDK with every attribute intact: register
 * `@opentelemetry/instrumentation-pg` and `db.statement` arrives as raw SQL, literals included, with the
 * same path carrying GenAI prompts and HTTP bodies. Every other capture stream has had a filter since
 * the redaction slice; spans did not, so there was no way to scrub or drop one short of not consuming
 * OTel at all. `status` is widened to `string` here rather than importing the union upward.
 */
export interface FilterableSpan {
  spanId: string;
  parentSpanId?: string;
  operation: string;
  /** The child span's description, or the transaction root's NAME (see the root projection). */
  description?: string;
  status: string;
  startTimestampMs: number;
  endTimestampMs?: number;
  durationNanos?: number;
  attributes?: Record<string, unknown>;
}

/**
 * Mutate a span (or return a new one) to keep it, or return null to DROP it.
 *
 * Runs for the transaction ROOT as well as every child. Dropping the root drops the whole transaction,
 * children included — there is no transaction without its root.
 */
export type SpanFilter = (span: FilterableSpan) => FilterableSpan | null;

/**
 * Report handler. Order at report entry: the `ignoreErrors` option, then `ignore`, then `before`; all of them run
 * before the recovery marker, assembly and upload, so a dropped report leaves no queued bundle, marker or
 * attachment behind, and `after` is not called for it.
 */
export interface ReportHandler {
  /**
   * The FILTER: return `true` to DROP the report (Sentry `beforeSend` returning null, Bugsnag `onError` returning
   * false, Rollbar `checkIgnore`). It sees every crash and handled-error report the SDK builds (never a user-initiated bug report) with the configured default severity already applied, including an opaque
   * cross-origin "Script error." (not a native crash recovered on the next launch). It must be synchronous and must not mutate (use `before`); an async `ignore` is reported and the report is sent. FAILS OPEN: a throwing `ignore` is routed to
   * `onError` and the report is SENT, because a buggy filter must not silently lose reports.
   */
  ignore?: (request: ReportingRequest) => boolean;
  /**
   * Mutates the request, or returns null to veto it. This is the SCRUBBER, so it fails CLOSED: a throwing `before`
   * is routed to `onError` and the report is dropped (it may have been half-redacted). To drop reports safely use
   * `ignore`.
   */
  before?: (request: ReportingRequest) => ReportingRequest | null;
  /**
   * Runs once the report exists (Android `ReportHandler.onAfterReportCreated`): after `before`, and BEFORE
   * the bundle is assembled or uploaded, so it may still mutate the request (labels, attributes,
   * attachments). Not called when no report was created — a veto, no upload pipeline, or a report the
   * queue refused. How the upload ended is observable through the lifecycle events. A throwing handler
   * goes to `onError` and never breaks reporting.
   */
  after?: (request: ReportingRequest) => void;
}

/** The mutable redaction-filter state — the `filters` service in the internal container. */
export interface FilterStore {
  network: NetworkEventFilter | null;
  log: LogEventFilter | null;
  breadcrumb: BreadcrumbFilter | null;
  span: SpanFilter | null;
  report: ReportHandler | null;
  /** Diagnostic sink for a throwing filter (the event is then dropped). */
  readonly onError: (error: unknown) => void;
}

/** Create an empty filter store (all filters unset). */
export function createFilterStore(onError: (error: unknown) => void): FilterStore {
  return { network: null, log: null, breadcrumb: null, span: null, report: null, onError };
}

/**
 * Run a user filter (mutate/drop) safely: a null filter keeps `value`; a THROWING filter DROPS the
 * event (returns null — privacy-safe, we can't assume it was scrubbed) and routes once to `onError`.
 */
export function runFilter<T>(
  filter: ((value: T) => T | null) | null | undefined,
  value: T,
  onError: (error: unknown) => void,
): T | null {
  if (filter == null) {
    return value;
  }
  try {
    return filter(value);
  } catch (error) {
    onError(error);
    return null;
  }
}

/** Service token for the redaction filter store (resolved live by the capture pipeline). */
export const FiltersToken = serviceToken<FilterStore>('filters');
