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
 * Report handler. Order at report entry: the `ignoreErrors` option, the URL filters (`ignoreScriptUrls`, `ignoreExtensionErrors`; detected errors only), then `ignore`, then `before`; all of them run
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
   * Edits the request (in place or in a copy) and returns it, or returns `null` to veto it. ONLY an explicit `null`
   * vetoes. It must be synchronous.
   *
   * What it sees is what is sent: `report.email` already holds the user identifier (the request context's user, else the
   * global one), so deleting it or setting it to `null` sends no email. `report.attributes` already holds the global attributes
   * (`setAttribute`) and the request context's, the report's own over them (Android copies the global attributes into the report
   * before its handlers run), and is what the manifest sends: change a value, add one, or DELETE a key
   * (`delete request.report.attributes.plan`) to send none of it; replacing the object with `{}`, deleting it or setting it to `null`
   * sends none at all. Deleting is the way to remove one (a value that is not a string, a finite number, a boolean or a list of strings
   * is left out and told). What a handler removes is never put back (but see below for a forwarded report); `after` sees the same attributes. A forwarding client (an Electron renderer, a WebView) always merges its own, handler or not. An Electron renderer also sends the names a handler removed, or the JSON encoding dropped (the report's, the context's and the global ones), to main, which does not add its own global attribute of those names back: a name over 256 characters, or past the 1000th, is not sent and so can come back, and a malformed list is ignored (every global is added). A WebView sends no list: its handler's result is final for the page's own attributes, and native's global attributes always apply and win. Only when a `before` or `after` handler is set (without one, assembly merges the layers as before). A report that does not go through the
   * handlers (a native crash recovered on the next launch) still gets the global ones at assembly.
   *
   * FAILS OPEN (owner decision 2026-12-06, the Android SDK's behaviour: its `BugseeIssueReportingCoordinator` wraps each
   * handler so a failing one never loses the report): a crash or error report is rare, and dropping it would leave the
   * application with no record of it. Whatever goes wrong, what is sent is built ONLY from what the handler produced, and
   * nothing it changed or removed is ever put back:
   * - It THROWS: told to `onError` twice (its error, then `ReportHandler.before threw: the report was sent as the request
   *   stood when it threw`); the request is sent as its in-place edits left it.
   * - It returns a COPY (any object other than the request and its report) that is not a whole request: told once; the copy
   *   is sent. A field the SDK reads that fails its check (of the wrong type, not the copy's own, a crash that cannot be
   *   serialised) is LEFT OUT (an optional one: summary, description, email, crash, attachments, userAttachments; deleting
   *   one of these, or `attributes`, is no problem at all) or sent EMPTY (labels, signatures, attributes of the wrong type);
   *   only the structural strings (the ids, type, severity, the source's type and mechanism) come from the request as it
   *   was, since they hold no user content. A copy without a report (`{}`) sends a MINIMAL report: the SDK's defaults, and
   *   a MINIMAL crash (`Error` and one constant frame, `<unusable crash>`: nothing of the original, whose frames the handler
   *   may have scrubbed in place; such reports of an app group into two issues, handled and not, as the worker signs
   *   `handled` too). A crash it left unusable (not an
   *   object, no exception object) is sent as the same minimal crash; one it left that cannot be serialised is stripped
   *   from what it left (its exception names and frames, never a reason, a local or a source line); one it removed stays
   *   removed.
   * - It returns anything else (`undefined` from a forgotten return, a primitive, an array, the report alone) or edits in
   *   place and breaks a field: told once; the request is sent as its in-place edits left it, a broken field left out or
   *   emptied as above (a deleted `report` sends a minimal one).
   * - It returns a PROMISE (an `async` handler): told once (`ReportHandler.before returned a promise: the report was sent
   *   without waiting for it`); the report is sent at once, as the request stood when `before` RETURNED (its edits before
   *   the first `await`), DETACHED from the object it keeps editing. Its settling, a rejection included, is ignored.
   *
   * WHAT CAN STILL BE PARTIAL (the trade-off of failing open): a `before` that throws half-way sends the fields it had not
   * scrubbed yet; an `async` one sends every field it scrubs AFTER its first `await` unscrubbed; one that returns garbage
   * after editing in place sends what it had edited so far. An application that must never send unscrubbed data should
   * scrub synchronously, wrap the scrubber, and set the fields to a safe value in a `finally` block (or return `null`).
   */
  before?: (request: ReportingRequest) => ReportingRequest | null;
  /**
   * Runs once the report exists (Android `ReportHandler.onAfterReportCreated`): after `before`, and BEFORE
   * the bundle is assembled or uploaded, so it may still mutate the request (labels, attributes,
   * attachments). Not called when no report was created — a veto, no upload pipeline, or a report the
   * queue refused. How the upload ended is observable through the lifecycle events. A throwing handler
   * goes to `onError` and never breaks reporting. A field it sets to the wrong type is LEFT OUT by assembly
   * (or the SDK's default summary is sent), told once for the whole report: never put back from anywhere.
   * One it leaves the request unsendable with (the report or the source deleted) has it sent neutralised as
   * `before`'s would be (a minimal report, the minimal crash), told once (`ReportHandler.after left the
   * request unsendable`). A crash it leaves that cannot be serialised costs only the crash: the rest of the
   * report is sent as it left it, with the crash stripped to its exception names and frames, told once by
   * assembly (`Report crash cannot be serialised (...): sent stripped ...`). The recovery marker is rewritten with what it left; when that fails the marker is removed, so a
   * crash before the upload never sends the pre-`after` request.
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
 * Never throws: callers run on the application's own paths (a fetch, a console call, a report), so a
 * throwing `onError` is contained here too.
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
    try {
      onError(error);
    } catch {
      // the diagnostic sink threw too: the value is still dropped
    }
    return null;
  }
}

/** Service token for the redaction filter store (resolved live by the capture pipeline). */
export const FiltersToken = serviceToken<FilterStore>('filters');
