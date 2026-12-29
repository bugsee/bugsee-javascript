import {
  BugseeOption,
  type EnvironmentEnvelope,
  type FileType,
  type LogLevel,
  logLevelToWire,
  type Mechanism,
  normalizeView,
  sanitizeRoutePattern,
} from '@bugsee/protocol';
import {
  createServiceContainer,
  defineService,
  type Provider,
  type Service,
  type ServiceContainer,
  type ServiceToken,
  serviceToken,
} from '@bugsee/service';
import type {
  AttributeValue,
  LogLevelName,
  NameExtensionMapping,
  SeverityName,
} from '@bugsee/types';
import {
  ArrayIsArray,
  isThenable,
  MathFloor,
  NumberIsFinite,
  NumberIsInteger,
  normalizeTimeout,
  ObjectCreate,
  ObjectDefineProperty,
  ObjectEntries,
  ObjectFromEntries,
  ObjectGetOwnPropertyNames,
  ObjectGetPrototypeOf,
  ObjectHasOwn,
  ObjectIsExtensible,
  ObjectKeys,
  reportGuarded,
} from '@bugsee/util';
import {
  encodeRequestForMarker,
  limitAttachmentsForMarker,
  normalizeReportAttachments,
  reportChangeSignature,
  signatureHasOverLimit,
} from './attachments';
import { type BlackoutState, BlackoutToken, createBlackoutState } from './blackout';
import type { BundleAssemblyContext } from './bundle-assembler';
import { assembleBundleStream } from './bundle-stream-assembler';
import { createCaptureAggregator } from './capture-aggregator';
import { createCaptureCoordinator, type OptionGate } from './capture-coordinator';
import { CaptureDataEntryBase } from './capture-data-entry';
import { createCaptureExporter } from './capture-exporter';
import {
  type CarrierBlackoutOwner,
  claimCarrierBlackoutOwner,
  getCarrier,
  getCarrierBlackout,
  getCarrierBlackoutOwner,
  getCarrierLifecycleSlot,
  getCarrierRelaunchEpoch,
  getCarrierRelaunching,
  setCarrierBlackout,
} from './carrier';
import { type Clock, ClockToken, createSystemClock } from './clock';
import {
  type CaptureDataEntry,
  type CaptureEntryStream,
  type CaptureProviderInit,
  type CaptureStore,
  CaptureStoreToken,
  type Client,
  type OptionsContainer,
} from './contracts';
import {
  applyExceptionOptions,
  buildCrashJson,
  type CrashJson,
  describeCauseValue,
  describeSuppressed,
  describeThrown,
  errorSummary,
  type FrameEnricher,
  isExtensionFile,
  stackOf,
  stackWithHeader,
  takeDisplayOnlyContext,
} from './crash';
import {
  checkOrSetAlreadyCaught,
  currentClaim,
  identifiable,
  isAlreadyCaught,
  releaseClaim,
} from './dedup';
import {
  createDetectedReportLimiter,
  type DetectedReportAdmission,
  FLOOD_CONTROLLED_MECHANISMS,
  floodControlExemption,
  inheritFloodNote,
  resolveDetectedReportLimit,
  resubmissionOf,
} from './detected-report-limiter';
import { createDetectionCoordinator } from './detection-coordinator';
import type { IdentifiedBundle } from './durable-upload-pipeline';
import { createEnvironment } from './environment';
import { isErrorLike, readField, stringField } from './error-like';
import { BugseeError } from './errors';
import type { BreadcrumbInput, LogEvent } from './events';
import {
  type BreadcrumbFilter,
  createFilterStore,
  FiltersToken,
  type LogEventFilter,
  type NetworkEventFilter,
  type ReportHandler,
  runFilter,
  type SpanFilter,
} from './filters';
import { neverThrow } from './never-throw';
import { createNotifyRelay } from './notify-relay';
import { screenTrackerFor } from './screen-state';
import { callSiteFrames, parseV8Stack, type StackFrame, scrubStackText } from './stack';

export type { Breadcrumb, BreadcrumbInput } from './events';

import { createExtensionRegistry } from './extension-registry';
import { BugseeStatus } from './launch-status';
import {
  createLifecycleEmitter,
  LifecycleEvents,
  type LifecycleEventsListener,
  type LifecycleEventType,
} from './lifecycle-events';
import { isPlainRecord, NOT_A_LIST, snapshotList } from './list-snapshot';
import { isLogLevelEnabled, parseLogLevelName } from './log-level';
import { createMemoryCaptureStore } from './memory-capture-store';
import { createOperationDispatcher } from './operation-dispatcher';
import {
  createOptionsContainer,
  DETECTED_REPORT_LIMIT_OPTION_KEY,
  IGNORE_ERRORS_OPTION_KEY,
  IGNORE_EXTENSION_ERRORS_OPTION_KEY,
  IGNORE_SCRIPT_URLS_OPTION_KEY,
  REPORT_UNHANDLED_REJECTIONS_AS_HANDLED_OPTION_KEY,
} from './options';
import { createRateLimiter, type RateLimiterOptions } from './rate-limiter';
import { createReportIgnorer, type IgnoreErrorRule, isFilterableReport } from './report-ignore';
import type { ReportMarkerStore } from './report-marker-store';
import {
  attributesSettled,
  carryAttributeDecision,
  carryIdempotencyKey,
  createReportingRequest,
  describeNonRequest,
  emailSettled,
  generateReportId,
  hasDefaultSeverity,
  idempotencyKeyOf,
  MAX_REPORT_LIST,
  neutralizeRequest,
  parseSeverityName,
  type ReportAttachmentInput,
  type ReportingRequest,
  requestProblems,
  requestSkeleton,
  settleAttributes,
  settleEmail,
  settleLists,
  thrownValueOf,
  unassemblableProblems,
  upgradeTargetOf,
  withheldAttributes,
} from './reporting';
import {
  type ContextProvider,
  ContextProviderToken,
  type RequestContextSnapshot,
  readContextString,
} from './request-context';
import { readableRequest, settableAttribute, snapshotRequestContext } from './request-snapshot';
import {
  createScriptUrlIgnorer,
  exemptFromUrlFilters,
  isDetectedScriptReport,
  isExtensionOnlyReport,
  isUrlExempt,
  isUrlFiltered,
} from './script-url-filter';
import type { ServiceRegistrar, ServiceResolver } from './services';
import { messageKey, messageText } from './text-bound';
import {
  type Bundle,
  isUploadSettled,
  type NotifyItem,
  type NotifyResult,
  type UploadPipeline,
  UploadPipelineToken,
  type UploadResult,
} from './transport';
import { createTriggerPipeline, type TriggerPipeline } from './trigger-pipeline';

// The Client facade — the runtime-agnostic composition root that wires the kernel
// together: registration seams, identity/attribute delegation to the single global
// Environment, manual capture entry points, lifecycle (launch/stop/flush), and the
// report/upload path. When given a report assembler's inputs (appToken + environment + upload
// pipeline), the Client builds the trigger pipeline itself (assembleBundle over the exporter
// drain); logException instance-dedups + rate-limits, then reports. A dropped result is
// `{ ok: false }`. Platform specifics (EnvironmentEnvelope factory, transport impls, DOM) are
// injected.

/**
 * Periodic scheduler driving the capture-store tick (part rotation + out-of-window cleanup).
 * Injectable for tests and for edge/lambda (where a long-lived timer is undesirable — pass a no-op).
 * Defaults to the global setInterval/clearInterval.
 */
export interface Scheduler {
  setInterval(callback: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
  /**
   * OPTIONAL (the browser provides it, #519): run `callback` in a LATER task at background priority, so non-urgent work (the
   * capture-store tick) never competes with the page's interactions. Absent = such work runs where it is triggered. An implementation
   * runs the callback at once when deferring could lose it (a hidden page).
   */
  postBackground?(callback: () => void): void;
  /**
   * OPTIONAL (the browser provides it, #519; the default scheduler does on runtimes with `setImmediate`, #738): resolves once the host has had its turn (`scheduler.yield()`). The report assembler
   * awaits it between slices of a long read. It MUST settle (a rejection or a throw is ignored; one that never settles would stall that report and those queued behind it).
   */
  yield?(): Promise<void>;
}

// The scheduler's typed identity in the internal container; the client registers the
// resolved scheduler (injected or the default global timers) so it is resolvable via getService.
export const SchedulerToken = serviceToken<Scheduler>('scheduler');

const globalTimers = globalThis as unknown as {
  setInterval(cb: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
};

/** The default scheduler: the global timers, unref'd where supported. */
export const defaultScheduler: Scheduler = {
  setInterval: (callback, ms) => {
    const handle = globalTimers.setInterval(callback, ms);
    // A background cleanup timer must not keep a Node process alive; unref where supported (no-op
    // in the browser, where setInterval returns a number).
    (handle as { unref?: () => void }).unref?.();
    return handle;
  },
  clearInterval: (handle) => globalTimers.clearInterval(handle),
  // The next task (#738): a report read in slices (see `yieldToMain`) lets the host's own requests and timers run between them
  // instead of holding the loop for the whole assembly. Only where the runtime has `setImmediate` (Node, Bun, Electron's main):
  // anywhere else the yield is a no-op, because a timer is NOT a safe stand-in: a hidden page throttles it to a second, and a
  // report that waits a second per slice may never leave before the page is gone. The browser brings its own (visibility-aware)
  // yield. Read when called: a host or a test that swaps it is honoured.
  yield: () =>
    new Promise<void>((resolve) => {
      const host = globalThis as unknown as { setImmediate?: (callback: () => void) => unknown };
      if (typeof host.setImmediate === 'function') {
        host.setImmediate(resolve);
      } else {
        resolve();
      }
    }),
};

// The scheduler's yield as the assembler's `yieldToMain`: `async`, so a synchronous throw of a custom scheduler becomes a rejection the
// assembler ignores (a yield that fails must not fail the report it paces).
//
// A bounded flush(t) / stop(t) (#750) is a deadline the host set: a busy loop can spend that deadline on the turns this pacing hands
// away, so while one is pending `urgency` says so and every yield collapses to nothing: the one an assembly is ALREADY parked on too
// (it is raced against the urgency signal). Counted, not flagged, so concurrent bounded calls hold it until the last has settled.
/** @internal exported for its test */
export const createUrgency = () => {
  let pending = 0;
  const waiters = new Set<() => void>();
  return {
    /** Yields currently parked on the signal (a settled yield must leave none behind). */
    waiting: (): number => waiters.size,
    /** A bounded call began; returns the release to call once it settled. */
    enter: (): (() => void) => {
      pending += 1;
      for (const wake of [...waiters]) wake();
      return () => {
        pending -= 1;
      };
    },
    yieldOf: (scheduler: Scheduler) => async (): Promise<void> => {
      if (pending > 0) return;
      let wake!: () => void;
      const urgent = new Promise<void>((resolve) => {
        wake = resolve;
        waiters.add(resolve);
      });
      try {
        await Promise.race([(scheduler.yield as NonNullable<Scheduler['yield']>)(), urgent]);
      } finally {
        waiters.delete(wake);
      }
    },
  };
};

const globalTimeout = globalThis as unknown as {
  setTimeout(cb: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
};
// A flush/stop deadline timer; unref'd so it never keeps a process alive when the drain wins, and cancelled by the caller once the
// race is decided (a browser's timer has no unref: left running, a flush(30_000) that drained at once stayed pending for 30 s).
const deadlineTimer = (ms: number): { elapsed: Promise<void>; cancel: () => void } => {
  let handle: unknown;
  const elapsed = new Promise<void>((resolve) => {
    handle = globalTimeout.setTimeout(resolve, ms);
    (handle as { unref?: () => void }).unref?.();
  });
  return { elapsed, cancel: () => globalTimeout.clearTimeout(handle) };
};

// The report description for an error: its stack, plus the `cause` chain (standard JS error chaining /
// Sentry-style LinkedErrors) — so wrapped context, e.g. the React component stack a framework adapter
// links via `error.cause`, travels with the report. Bounded depth + a seen-set guard against cycles. A
// non-Error cause (a string, an object) is the LAST link: described by class and message, never its JSON,
// and nothing below it is followed. The members of a real AggregateError follow as `Suppressed:` lines.
// A non-Error VALUE, and an Error with no stack, no cause and no members, yield `undefined` (no description).
const MAX_CAUSE_DEPTH = 5;

/**
 * A `ReportHandler.before` dropped this client's report(s) of a thrown object: the TYPES of the reports it dropped (round 15, owner rule:
 * only an explicit null vetoes THAT report). A later report of one of them stays quiet behind the veto; one of another type does not.
 */
class Veto {
  readonly #types: ReadonlySet<unknown>;
  /** Flood control DROPPED a report of this object (see `upgradeToCrash`): carried through every merge so no later veto loses it. */
  readonly flood: boolean;
  constructor(flood: boolean, ...types: unknown[]) {
    this.flood = flood;
    this.#types = new Set(types);
  }
  vetoes(type: unknown): boolean {
    return this.#types.has(type);
  }
  /** This veto plus `type`; `flood` defaults to this veto's, so a merge never loses a flood drop. */
  with(type: unknown, flood = this.flood): Veto {
    return new Veto(flood, ...this.#types, type);
  }
}
/** How many times the application's capture-storm guard a flood-controlled detected `logException` may take before it is dropped unasked. */
const DETECTED_STORM_FACTOR = 10;
/** Frames of an adapter-supplied stack string; the injected parser can throw, and that must cost the location, not the report. */
function parseSupplied(stack: string, parse: (stack: string) => StackFrame[]): StackFrame[] {
  try {
    return parse(stack);
  } catch {
    return [];
  }
}

function describeError(
  error: unknown,
  callSite: readonly string[] = [],
  context?: Error,
): string | undefined {
  if (!isErrorLike(error)) return undefined;
  const base = stackOf(error);
  const causes: string[] = [];
  const seen = new Set<unknown>([error]);
  let current: unknown = readField(error, 'cause');
  while (
    current !== undefined &&
    current !== null &&
    !seen.has(current) &&
    causes.length < MAX_CAUSE_DEPTH
  ) {
    seen.add(current);
    if (typeof current === 'string' && current.trim() === '') break; // blank: crash.json drops it too
    if (!isErrorLike(current)) {
      // Not an Error (a string, an object): nothing below it to follow, but what it SAYS is the point of the wrapper that carried it.
      causes.push(`Caused by: ${describeCauseValue(current)}`);
      break;
    }
    causes.push(`Caused by: ${stackWithHeader(current) ?? stringField(current, 'message')}`);
    current = readField(current, 'cause');
  }
  // This report's display-only context (a React component stack): the last link, while the chain has room, and never twice.
  if (context !== undefined && !seen.has(context) && causes.length < MAX_CAUSE_DEPTH) {
    causes.push(`Caused by: ${stackWithHeader(context) ?? stringField(context, 'message')}`);
  }
  // The members of an AggregateError (`Promise.any`): the worker signs `suppressed` with UNSYMBOLICATED frames, so they are described here,
  // where they cannot change the grouping, rather than shipped in crash.json.
  const suppressed = describeSuppressed(error);
  if (base === undefined && causes.length === 0 && callSite.length === 0 && suppressed.length === 0)
    return undefined;
  // The call site (frames an enricher supplied for an error with none of its own) reads as the trace: right under the header, before any
  // linked cause (a React component stack must not push it out).
  // The raw stacks are scrubbed like the crash frames (round 14: a token in a script URL's query, the home directory in a Node path).
  return scrubStackText(
    [base ?? '', ...callSite, ...causes, ...suppressed].filter(Boolean).join('\n'),
  );
}

/** Options for logException (a focused core subset of Android ExceptionOptions). */
export interface LogExceptionOptions {
  /** Issue severity (default derived from the error issue type). */
  severity?: SeverityName;
  /** Extra labels for the issue. */
  labels?: string[];
  /**
   * Exception domain (Android `ExceptionOptions.Domain`, iOS `exceptionDomain`): a short category such as
   * `checkout` that categorises the error. Sent as `crash.json` `exception.domain`; JavaScript reports are not
   * grouped by it yet. A non-string or empty value is ignored and reported through `onError`.
   */
  domain?: string;
  /**
   * Number of top stack frames to leave out of issue grouping (Android `ExceptionOptions.SkipFrames`, iOS
   * `mergingRules[skipFrames]`). Hides the top N frames of the reported value's OWN stack. Use it when the
   * Error is created, or a non-Error is logged, inside a helper, so errors do not group at that helper. A
   * caught Error's stack does not contain your `logException` call, so skipping frames there hides where it
   * was thrown. The frames stay visible in the trace. Must be a non-negative integer; anything else is
   * ignored and reported through `onError`.
   */
  skipFrames?: number;
}

/**
 * {@link LogExceptionOptions} plus the wire `source.mechanism`. SDK-internal: the mobile SDKs expose no
 * such option, so the public `BugseeClient` does not accept it. Adapters and platform packages reach it
 * through {@link asInternalClient}.
 * @internal
 */
export interface InternalLogExceptionOptions extends LogExceptionOptions {
  /** Capture mechanism for the wire source (default 'programmatic'). */
  mechanism?: Mechanism;
  /**
   * The function whose caller is the application, when it is NOT the method the crash is built in: the
   * public `logException` wrapper supplies itself here so a non-Error throwable's synthetic stack starts
   * at the app's call site and `skipFrames` counts from there. The wrapper always overwrites it.
   * `sdkFrames` is the frames above the application when `Error.captureStackTrace` is unavailable.
   */
  callSite?: { boundary: (...args: never[]) => unknown; sdkFrames: number };
  /**
   * The application's call-site stack, captured by an adapter at CALL time (`captureCallSiteStack`) for a report that is built later
   * (held across a launch in flight) or from inside several SDK layers. Used for a non-Error value in place of a live capture.
   */
  callSiteStack?: string;
  /** Lines appended to the report description (a framework's component stack for a value that cannot carry a `cause`). */
  extraDescription?: string;
  /**
   * This report's display-only context (a framework's component stack, an Error), shown after the chain in crash.json and the
   * description. Given by an adapter that may HOLD the report (a launch in flight), so a context attached to the same instance for
   * another report meanwhile is never the one shown. A value that is not an Error is ignored (the attached context is used).
   */
  displayContext?: Error;
  /**
   * The error was not recovered from (a framework hook with no app recovery path, or a Service Worker handler's rethrow, where the
   * worker survives) but is NOT a crash: the report stays an `error`, with
   * `crash.json` `handled: false`, as an unhandled promise rejection already is.
   */
  unhandled?: boolean;
  /**
   * The SDK or an adapter DETECTED this error (a framework error hook, a server adapter's request error), as opposed to the
   * application asking for it: the report is flood-controlled like a window `error` / `unhandledrejection` (a per-signature budget and
   * a long-window cap, see `limitDetectedReports`), and a later detection of the same thrown object is the one incident, not a second
   * report. Never set by the public `logException` (it is stripped there): the application's own calls are its data and are not capped.
   */
  detected?: boolean;
}

/**
 * Options for {@link BugseeClient.upload} — a report the application (or the report dialog) asks for
 * explicitly, as opposed to one the SDK detects. Mirrors Android's `Bugsee.upload` /
 * `showReportDialog` field set.
 */
export interface UploadOptions {
  summary?: string;
  description?: string;
  /** Default `high`, as on mobile. */
  severity?: SeverityName;
  labels?: string[];
  /** Reporter email; when absent the global user identifier is used, as for any report. */
  email?: string;
  /** Files to attach (3 of 3 MB each at most; over-limit ones are dropped and reported via `onError`). */
  attachments?: ReportAttachmentInput[];
}

/**
 * {@link UploadOptions} plus the wire `source.type`. SDK-internal: the mobile SDKs expose no such option.
 * @internal
 */
export interface InternalUploadOptions extends UploadOptions {
  /**
   * Who asked: `code_upload` (the default — the app called `upload()` directly) or `code_dialog` (the
   * user filled in the report dialog). It is the report's `source.type` on the wire, which the viewer
   * shows and filters on.
   */
  trigger?: 'code_upload' | 'code_dialog';
}

/**
 * A report prepared ahead of time (Android: the report is built BEFORE the dialog is shown). The capture
 * is frozen at the moment of preparation, so what the user does while filling in a form never pushes the
 * incident out of the rolling buffer or into the report.
 */
export interface PreparedUpload {
  /** Send the report, carrying the capture as it was when prepared. At most once; `{ ok: false }` after. */
  send(options?: UploadOptions): Promise<UploadResult>;
  /** Release the frozen capture without sending anything. */
  discard(): void;
}

/** {@link PreparedUpload} whose `send` also accepts the internal `trigger`. @internal */
export interface InternalPreparedUpload extends PreparedUpload {
  send(options?: InternalUploadOptions): Promise<UploadResult>;
}

/** The public client surface, extending the provider-facing {@link Client} (grown per slice). */
export interface BugseeClient extends Client, ServiceResolver, ServiceRegistrar {
  registerExt<K extends keyof NameExtensionMapping>(name: K, api: NameExtensionMapping[K]): void;
  ext<K extends keyof NameExtensionMapping>(name: K): NameExtensionMapping[K];

  setUserIdentifier(id: string): void;
  getUserIdentifier(): string | null;
  clearUserIdentifier(): void;

  /**
   * Sets a global attribute, sent with every report. The key must be a string; the value a string, a finite number, a boolean or a
   * list of at most 1,000 strings (kept as a copy). A string value, or a list's entries counted together, is at most 1,024 characters
   * (round 21, Android `CUSTOM_ATTRIBUTE_MAX_LENGTH_LIMIT`; a longer one is refused, never cut). Anything else is refused and told to
   * `onError`, and the attribute is left as it was (round 18; an over-long list used to be kept and sent). A request context's
   * `setAttribute` (the node and edge stores) applies the same rule. A `report.attributes` value a report handler sets that cannot be
   * sent is left out with its key: the global or request-context value of that key is not sent in its place (round 22).
   */
  setAttribute(key: string, value: AttributeValue): void;
  getAttribute(key: string): AttributeValue | undefined;
  clearAttribute(key: string): void;
  clearAllAttributes(): void;
  getAllAttributes(): Record<string, AttributeValue>;

  // Redaction filters: each runs per captured event to mutate it or DROP it (return
  // null). A network filter REPLACES the built-in sanitizer. Pass null to clear. Settable any time.
  /**
   * Filter captured network events: mutate one, or return null to drop it.
   *
   * **A network filter REPLACES the built-in sanitizer — it does not layer on top of it.** Once a filter is
   * set, nothing is redacted unless the filter does it: URLs, headers, bodies and error text are captured
   * as-is. To keep the default redaction and add rules of your own, call the default sanitizer from inside
   * the filter:
   *
   * ```ts
   * import { getDefaultNetworkSanitizer } from '@bugsee/bugsee';
   * const defaults = getDefaultNetworkSanitizer(); // { sanitize, sanitizeUrl, sanitizeErrorMessage }
   * client.setNetworkEventFilter((event) =>
   *   event.url.includes('/health') ? null : defaults.sanitize(event),
   * );
   * ```
   *
   * The filter runs once per stage (`before`, `complete`, `error`, …) of a request, so a veto must be
   * returned for every stage of the requests you want gone.
   */
  setNetworkEventFilter(filter: NetworkEventFilter | null): void;
  setLogEventFilter(filter: LogEventFilter | null): void;
  setBreadcrumbFilter(filter: BreadcrumbFilter | null): void;
  /**
   * Filter performance spans: mutate one, or return null to drop it. Runs for the transaction ROOT and
   * for every child; dropping the root drops the whole transaction.
   *
   * The stream that most needs it is consumed OpenTelemetry: those spans arrive with every attribute
   * intact, so `db.statement` reaches the SDK as raw SQL with literals unless something scrubs it.
   */
  setSpanFilter(filter: SpanFilter | null): void;
  /**
   * `before` mutates/vetoes (return null) the report before assembly. `after` (Android
   * `onAfterReportCreated`) runs next, once the report exists and BEFORE the bundle is built or uploaded,
   * and may still mutate the request (labels, attributes, attachments). It is not called when no report
   * was created: a veto, no upload pipeline, or a report the queue refused. How the upload ended is
   * observable through the lifecycle events (`AfterReportUploaded`, `ReportUploadFailed`, ...). A throwing
   * handler is routed to `onError` and never breaks reporting.
   */
  setReportHandler(handler: ReportHandler | null): void;

  /**
   * Observe SDK lifecycle milestones (Android `setLifecycleEventsListener`). One listener at a time;
   * `null` clears it. See {@link LifecycleEvents} for the event names. A throwing listener is routed to
   * `onError` and never affects the SDK.
   *
   * The listener is PROCESS-level (Android keeps one static listener): it survives `relaunch()`, and the
   * `lifecycleEventsListener` launch option installs it before launch so Launching and Launched are
   * observable. Events are delivered after the SDK state has changed, and an event caused from inside a
   * listener (calling `launch()`, `stop()`, `startBlackout()`...) is queued until the listener returns.
   */
  setLifecycleEventsListener(listener: LifecycleEventsListener | null): void;

  // Manual capture entry points (Android parity). Each pushes a CaptureDataEntry.
  addBreadcrumb(breadcrumb: BreadcrumbInput): void;
  log(message: string, level?: LogLevel | LogLevelName, timestamp?: number): void;
  event(name: string, params?: Record<string, unknown>): void;
  trace(name: string, value: unknown): void;

  /**
   * Record the route the user is on, as the router's PATTERN (`/orders/:id`, never the concrete URL with its ids), as
   * the `route` system trace: a held step curve, de-duplicated, written only where the platform records one (the
   * browser, a WebView and an Electron renderer; Node and the edge runtimes hold the value and write nothing; several
   * Electron renderers interleave their values into one stream, as the `url` trace does). The framework
   * adapters call this on committed navigations; an application with its own router calls it too. The string is
   * sanitized like the page address (secret shapes, sensitive matrix segments), keeps no fragment and no query (a `?`
   * that is router syntax, an optional parameter such as `/:id?` or a regexp such as `/:id(colou?r)`, stays; any other
   * starts a query and is cut: after a plain word, after a param that is not a bare name, or in a group when a `=` or `&` follows; an
   * optional literal character such as Express's `/ab?cd` is read as a query), drops userinfo (`user:pw@host`) and redacts an e-mail address in a path segment (plain, `%40`-encoded or non-ASCII), and
   * is clipped at 1024 characters. An unusable value (not a string, or empty once the query is gone) is ignored. Called
   * before `launch()` on a client you hold, the value is held and written at launch (the framework adapters resolve the
   * launched client first and DROP a navigation reported before one exists). A no-op once the SDK has been killed.
   */
  setRoute(route: string): void;
  /**
   * Record the screen the user is looking at as the `view` system trace (Android's `{name, type}`): a string or
   * `{ name, type? }` (the component or view name, and the producer, e.g. the adapter id), or `null` for "no view"
   * (written as `"$$none"`). Held and de-duplicated: repeating the current view writes nothing. Best effort on the web:
   * a framework adapter supplies a name only when it can read a non-minified one, so this call is the only guaranteed
   * source. A native WebView host owns `view`, so a WebView page writes no `view`. Fields are sanitized and clipped at
   * 256 characters (the `view` value is informational: a component name gets no e-mail or query treatment, only the secret-shape
   * redaction); an unusable value is ignored. Same launch/kill rules as {@link setRoute}.
   */
  setView(view: string | { name: string; type?: string } | null): void;

  /**
   * Capture an exception (instance-deduped + rate-limited) and trigger a report.
   *
   * In a client that uploads itself (browser, Node, Bun, Electron main, workers, edge) the returned promise settles
   * when the upload does, not when the report is queued. In an Electron renderer it settles once the report is handed
   * to the main process (before the session handshake a report is held and resolves `{ ok: false }` after up to 10 s
   * from the first held report, or at once if more than 10 are held); in a WebView, once it is handed to the native
   * host. In a client that uploads itself, a retryable failure (the collector unreachable, a 5xx) is retried with
   * back-off of about 10 s, 20 s and 40 s, so against a collector that cannot be reached it resolves `{ ok: false }`
   * after about 70 s or longer: each request can itself take up to 30 s to time out, and a failure at the upload step
   * after the session step succeeded adds its own back-off. That is by design. Do not `await` it on a path a user is
   * waiting on (an error handler, a request, a navigation): call it without awaiting, or race it against your own
   * deadline. A bounded `stop(timeout)` returns `false` at its deadline and then stops further retries; it does not abort a
   * request already on the wire. This promise then settles once any attempt on the wire has finished (at once for a
   * refused connection); `flush(timeout)` only bounds your own wait and does not end the retries. Where a durable queue
   * keeps a copy (Node, Bun, browser), an `{ ok: false }` result carries `retained: true`; for a retained, non-permanent
   * failure the next launch uploads it, so do not report the same error again (a permanent one is not retried). The same applies to `upload()` and to `send()` of `prepareUpload()`.
   *
   * In a client that uploads itself, the final failure is not reported through `onError`, apart from the collector
   * disabling the SDK (reported once) and storage errors (a bundle or marker that could not be stored, including the
   * "unrecoverable" message). Read the resolved result, or listen (`setLifecycleEventsListener`) for the
   * `ReportUploadFailed` / `ReportUploadFailedWithFutureRetry` lifecycle events. An Electron renderer or a WebView
   * fires no `ReportUploadFailed*` event; a renderer tells `onError` about a handshake that never came and about a
   * dropped report.
   */
  logException(error: unknown, options?: LogExceptionOptions): Promise<UploadResult>;

  /**
   * Relay a message to the app's configured messaging integrations (Slack, webhooks, ...) — mobile
   * `Bugsee.notify`. It skips the bug-report pipeline: no video, logs or events, just the message.
   *
   * Notifications are queued, sent in batches (window: the `notifyFlushDelay` launch option, default 0 =
   * the end of the current tick) and retried with backoff. `urgent` sends this one at once, ahead of
   * the window. An empty `title`, a call before `launch()` or after `stop()`, and a SDK killed by the
   * collector are silent no-ops. `fields` keeps only string values. `flush()`/`stop()` deliver what is
   * pending. Unlike mobile the queue is in memory: a page closed with an unsent message loses it.
   */
  notify(
    title: string,
    body?: string,
    severity?: SeverityName,
    fields?: Record<string, string>,
    urgent?: boolean,
  ): void;

  /**
   * Send a report on request (Android `Bugsee.upload`). Unlike {@link logException} it is neither
   * instance-deduped nor rate-limited — every call is something a person or the app explicitly wanted
   * — but it still runs the report handler (`before` may mutate or veto it). A silent no-op
   * (`{ ok: false }`) after `stop()` or once the SDK has been killed.
   */
  upload(options?: UploadOptions): Promise<UploadResult>;

  /**
   * Freeze the capture NOW and return a handle that sends it later (the report dialog uses this, as the
   * mobile SDKs do). `null` after `stop()` or once the SDK has been killed.
   */
  prepareUpload(): PreparedUpload | null;

  // Blackout (mobile `startBlackout`/`endBlackout`/`isBlackout`).
  /**
   * Suppress ALL visual / interaction capture (session replay, input presses, `ui.*` interaction
   * breadcrumbs, the report-time view hierarchy) until {@link endBlackout}. Logs, network, traces and
   * events continue (so do request/response bodies, navigation URLs and `video.aux` geometry). Idempotent and NOT counted: one `endBlackout()` ends any
   * number of calls, as on mobile.
   *
   * A NO-OP while the client is not launched (before it is launched, after `stop()`, or once the SDK has been
   * killed): there is nothing to suppress yet, and the call is not remembered. To be dark from the very first
   * frame use the `startInBlackout` launch option (browser) instead of calling this right after `launch()`.
   */
  startBlackout(): void;
  /**
   * End a blackout; visual capture resumes (replay with a fresh full snapshot). No-op when not active.
   *
   * PRIVACY: the replay snapshot is taken from the LIVE page at this moment, so if the sensitive view is
   * still on screen it contains whatever it holds then, including values typed during the blackout when
   * `maskAllInputs` is false. Call `endBlackout()` only AFTER the sensitive view is gone.
   */
  endBlackout(): void;
  /** Whether a blackout is currently in force. */
  isBlackout(): boolean;

  // Lifecycle.
  /** Start capture + detection. Idempotent — a second call while launched is ignored. */
  launch(): void;
  isLaunched(): boolean;
  /** The lifecycle state (Stopped / Launching / Launched / Stopping). `Stopping` lasts until the drain settles. */
  getStatus(): BugseeStatus;
  /** The effective launch options (host-supplied over defaults), by canonical `com.bugsee.option.*` key. */
  getLaunchOptions(): Record<string, unknown>;
  /** Only the options the host supplied at launch, by canonical key. */
  getHostLaunchOptions(): Record<string, unknown>;
  /**
   * Stop capture + detection and drain pending uploads. Resolves true if drained within `timeout`; false means
   * they could not be delivered in time — and then their retries are suspended (undelivered bundles stay staged
   * for the next launch), so no back-off timer outlives the stop. Without a `timeout` it waits for every retry —
   * unless another, bounded stop() gives up meanwhile: the retries belong to the one shared drain, so the latest
   * caller's "give up" suspends them for every caller (the SDK is being stopped; nobody is left to keep them).
   * The stop relaunch() issues is the exception: the process stays up, so the old client's retries keep running.
   *
   * `timeout` (ms) is normalised once: `NaN`, a negative value or `-Infinity` means "do not wait" (0); `Infinity` or
   * 2^31-1 ms or more means no bound, like omitting it (a larger value would overflow a timer and fire at once).
   */
  stop(timeout?: number): Promise<boolean>;
  /** Drain pending uploads. Resolves true if drained within `timeout` (ms; normalised like {@link BugseeClient.stop}'s). */
  flush(timeout?: number): Promise<boolean>;
}

/**
 * The client as the SDK's own packages see it: the public {@link BugseeClient} plus the wire-level
 * options (`mechanism`, `trigger`) the public surface deliberately omits. A subtype, so it is assignable
 * to `BugseeClient`; the reverse needs {@link asInternalClient}.
 * @internal
 */
export interface InternalBugseeClient extends BugseeClient {
  logException(error: unknown, options?: InternalLogExceptionOptions): Promise<UploadResult>;
  upload(options?: InternalUploadOptions): Promise<UploadResult>;
  prepareUpload(): InternalPreparedUpload | null;
  /**
   * Emit a lifecycle event from a platform tier that owns the milestone (the browser report dialog
   * emits BeforeReportShown / AfterReportShown through this). Never throws. Internal: on the PUBLIC
   * surface an application could fake SDK events.
   */
  emitLifecycleEvent(eventType: LifecycleEventType, data?: unknown): void;
  /**
   * A blackout raised SILENTLY before `launch()` (`startInBlackout`) owes the application one BlackoutStarted: owe
   * it. It is announced after Launching/Launched when the client is still launched and still dark, and BEFORE
   * the BlackoutEnded of a Launching listener that lifts the blackout at once, so Started always precedes Ended
   * Without this call a silent hold never announces itself.
   */
  deferBlackoutStarted(): void;
  /**
   * `count` detected reports a platform dropped BEFORE they reached this client (Electron main's per-window rate on what a renderer
   * forwards): counted by flood control as drops, noted on the next detected report sent; each `reason` is told once through `onError`.
   * Never throws.
   */
  noteDroppedUpstream(count: number, reason: string): void;
  /**
   * Run `listener` once when the collector's KILL_SDK verdict switches this SDK off (never on a plain `stop()`), so a
   * diagnostic that keeps working on its own (a rolling profiler) can stand down. At once when already killed.
   */
  onKill(listener: () => void): void;
  /**
   * Round 24: the shared, UNBOUNDED drain of the latest `stop()` (true at once when none was started), for a platform that only
   * OBSERVES it (node marks a clean stop when it completes). Unlike a repeat `stop()` it takes no hold on the pipeline's retry
   * back-offs: an observer is not a caller awaiting delivery, and holding for it kept the process alive after `stop(timeout)` answered.
   */
  stopDrain(): Promise<boolean>;
}

/**
 * What `createClient` returns: the internal client WITHOUT `emitLifecycleEvent`, which exists only behind
 * {@link asInternalClient} so application code cannot fake SDK events.
 * @internal
 */
export type CreatedClient = Omit<
  InternalBugseeClient,
  'emitLifecycleEvent' | 'deferBlackoutStarted' | 'noteDroppedUpstream' | 'onKill' | 'stopDrain'
>;

/**
 * View a public client through its internal surface. Returns a COPY of the client carrying the unstripped
 * wire-level `logException` / `upload` / `prepareUpload` (the public methods strip `trigger` / `mechanism`
 * at runtime), so it is NOT the same object as `client` and a wrapper that replaces public methods on the
 * client does not affect it. A client without the brand (a test double) is cast as is. This is an SDK-internal
 * seam, not a security boundary: code that can import `@bugsee/core` can call it.
 * @internal
 */
export function asInternalClient(client: BugseeClient): InternalBugseeClient {
  const internal = (client as { [INTERNAL_METHODS]?: InternalMethods })[INTERNAL_METHODS];
  // A client without the brand was not made by `createClient` (a test double): nothing to unwrap.
  return internal === undefined ? (client as InternalBugseeClient) : { ...client, ...internal };
}

// The wire-level methods of a client, kept under a symbol so the PUBLIC `upload` / `logException` /
// `prepareUpload` can strip `trigger` / `mechanism` at RUNTIME (types alone do not stop plain JavaScript from
// forging `code_dialog`). `Symbol.for`, so two copies of this module (the ESM and CJS builds) agree on it;
// an enumerable own property, so a platform wrapper that spreads the client carries it along.
const INTERNAL_METHODS = Symbol.for('com.bugsee.internal-client');
type InternalMethods = Pick<
  InternalBugseeClient,
  | 'logException'
  | 'upload'
  | 'prepareUpload'
  | 'emitLifecycleEvent'
  | 'deferBlackoutStarted'
  | 'noteDroppedUpstream'
  | 'onKill'
  | 'stopDrain'
>;

/**
 * `options` without `keys` (and with `own` added); anything that is not an object (null, a string) counts as none. Nothing of the
 * app's object is read HERE: the result inherits from it, so a throwing getter or a revoked Proxy is met by the guarded read of the
 * method it is handed to (`readOptions`), never by this public wrapper (round 18).
 */
function withoutWireOptions<T>(
  options: T,
  keys: readonly string[],
  own: Record<string, unknown> = {},
): T | undefined {
  const given = typeof options === 'object' && options !== null;
  if (!given && ObjectKeys(own).length === 0) {
    return undefined;
  }
  const copy = ObjectCreate(given ? options : null) as Record<string, unknown>;
  optionWrappers.add(copy);
  for (const key of keys) {
    ObjectDefineProperty(copy, key, { value: undefined });
  }
  // Defined, not assigned: an assignment walks the inherited chain for a setter, which is the app's object (a revoked Proxy throws).
  for (const [key, value] of ObjectEntries(own)) {
    ObjectDefineProperty(copy, key, { value, enumerable: true });
  }
  return copy as T;
}

/**
 * Each of `keys` read ONCE from the options a public method was handed, guarded: one that cannot be read (a throwing getter, a
 * revoked Proxy) is left out, and `tell` is told ONCE what was (round 18). Anything that is not an object counts as no options.
 */
function readOptions<K extends string>(
  options: unknown,
  keys: readonly K[],
): { read: Partial<Record<K, unknown>>; unreadable: readonly K[] } {
  const read: Partial<Record<K, unknown>> = {};
  const unreadable: K[] = [];
  if (typeof options === 'object' && options !== null) {
    // A wrapper's own keys are the SDK's (blanked wire keys, internal values); the rest are the APP's object, read with IT as `this`
    // (round 19: a getter reading a `#private` field ran on the wrapper, threw, and was told as unreadable).
    const app: unknown = optionWrappers.has(options) ? ObjectGetPrototypeOf(options) : options;
    for (const key of keys) {
      try {
        const own = ObjectHasOwn(options, key); // for the app's own object both branches read the same
        read[key] = own
          ? (options as Record<K, unknown>)[key]
          : app === null
            ? undefined
            : (app as Record<K, unknown>)[key];
      } catch {
        unreadable.push(key);
      }
    }
  }
  return { read, unreadable };
}

/** The objects {@link withoutWireOptions} made (each inherits the app's options). */
const optionWrappers = new WeakSet<object>();

/**
 * What `readOptions` left out, as the one error `method` tells (undefined: nothing was). Only the PUBLIC options are named: the
 * internal ones are the SDK's own, and the app that broke its options object never wrote them.
 */
function unreadableOptions(
  method: string,
  unreadable: readonly string[],
  publicKeys: readonly string[],
): Error | undefined {
  const named = unreadable.filter((key) => publicKeys.includes(key));
  return named.length === 0
    ? undefined
    : new Error(
        `${method}: ignoring options that cannot be read: ${named.map((key) => `\`${key}\``).join(', ')}`,
      );
}

/** A readable plain object's own fields, copied once; `undefined` when it is not one or cannot be read (never throws). */
function plainCopy(value: unknown): Record<string, unknown> | undefined {
  if (!isPlainRecord(value)) return undefined;
  try {
    return { ...(value as Record<string, unknown>) };
  } catch {
    return undefined;
  }
}

/** A time in ms: a finite number, else `undefined`. */
function timeOf(value: unknown): number | undefined {
  return typeof value === 'number' && NumberIsFinite(value) ? value : undefined;
}

/** A log message as text, turned into text ONCE (a value that answers differently each time is read once); `undefined` when it cannot be. */
function textOf(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  try {
    return typeof value === 'symbol' ? value.toString() : String(value);
  } catch {
    return undefined;
  }
}

/** A log entry as the collector takes it (a string message, a numeric level, a time), or `undefined` when it is not one. */
function wireLogEntry(value: unknown): LogEvent | undefined {
  const entry = plainCopy(value);
  if (entry === undefined) return undefined;
  const name = parseLogLevelName(entry.level);
  const timestamp = timeOf(entry.timestamp);
  if (typeof entry.message !== 'string' || name === undefined || timestamp === undefined) {
    return undefined;
  }
  return { ...entry, timestamp, level: logLevelToWire(name) } as unknown as LogEvent;
}

/** The options a public call reads; the first `PUBLIC_…` of each are the public ones (`LogExceptionOptions`, `UploadOptions`). */
const PUBLIC_EXCEPTION_OPTIONS = 4;
const PUBLIC_UPLOAD_OPTIONS = 6;
const EXCEPTION_OPTION_KEYS = [
  'severity',
  'labels',
  'domain',
  'skipFrames',
  'mechanism',
  'callSite',
  'callSiteStack',
  'extraDescription',
  'displayContext',
  'unhandled',
  'detected',
] as const;
const UPLOAD_OPTION_KEYS = [
  'summary',
  'description',
  'severity',
  'labels',
  'email',
  'attachments',
  'trigger',
] as const;

/** The public face of a freshly built client: the same methods, minus the wire-level options. */
function exposePublicSurface(
  client: InternalBugseeClient,
  // The application awaiting its OWN report is a caller awaiting delivery: the pipeline's retry back-offs hold the process until it
  // settles (round 24). Only here, on the public face: a report the SDK files itself through the internal surface holds nothing.
  whileAwaited: <T>(answer: Promise<T>) => Promise<T>,
): CreatedClient {
  const internal: InternalMethods = {
    logException: client.logException,
    upload: client.upload,
    prepareUpload: client.prepareUpload,
    emitLifecycleEvent: client.emitLifecycleEvent,
    deferBlackoutStarted: client.deferBlackoutStarted,
    noteDroppedUpstream: client.noteDroppedUpstream,
    onKill: client.onKill,
    stopDrain: client.stopDrain,
  };
  const {
    emitLifecycleEvent: _internalOnly,
    deferBlackoutStarted: _alsoInternalOnly,
    noteDroppedUpstream: _internalToo,
    onKill: _killInternal,
    stopDrain: _internalAsWell,
    ...publicMethods
  } = client;
  return {
    ...publicMethods,
    logException: function logException(error, options) {
      // The wrapper is itself an SDK frame: it names itself as the boundary so the application, not
      // `Object.logException`, is frame 0 of a non-Error's synthetic stack.
      // NOT a tail call: JavaScriptCore drops the frame of a function that tail-calls, which would make
      // `sdkFrames: 2` remove the application frame in the fallback path.
      const result = internal.logException(
        error,
        withoutWireOptions(options, ['mechanism', 'detected', 'unhandled'], {
          callSite: { boundary: logException, sdkFrames: 2 },
        }),
      );
      return whileAwaited(result);
    },
    upload: (options) => whileAwaited(internal.upload(withoutWireOptions(options, ['trigger']))),
    prepareUpload: () => {
      const prepared = internal.prepareUpload();
      return prepared === null
        ? null
        : {
            send: (options) =>
              whileAwaited(prepared.send(withoutWireOptions(options, ['trigger']))),
            discard: () => prepared.discard(),
          };
    },
    [INTERNAL_METHODS]: internal,
  } as CreatedClient;
}

/**
 * A pull-at-report snapshot source: given the report's wall-clock timestamp, returns extra capture
 * entries to merge into the assembled bundle (e.g. a browser DOM `viewtree`, or a node CPU `profile`).
 * Called once per live report at assembly time; may be synchronous (viewtree) OR async (a node CPU
 * profile — the inspector delivers it asynchronously), and the assembler awaits it either way.
 */
export type ReportSnapshotSource = (
  now: number,
) => readonly CaptureDataEntry[] | Promise<readonly CaptureDataEntry[]>;

export interface CreateClientOptions {
  /** Time source; injectable for tests. Default createSystemClock(). */
  clock?: Clock;
  /**
   * Runtime stack parser used to build the structured `crash.json` from a thrown Error's stack. The
   * browser tier injects its multi-engine (V8 + SpiderMonkey + JavaScriptCore) parser; V8 runtimes
   * (node/bun + Chromium) get the default {@link parseV8Stack}. Absent → crash.json still builds via
   * the V8 default.
   */
  stackParser?: (stack: string) => StackFrame[];
  /**
   * Add to a crash's parsed frames before they reach the wire — the seam the node tier attaches captured
   * LOCAL VARIABLES through. Core defines it and never implements one: the inspector is node-only.
   */
  enrichFrames?: FrameEnricher;
  /**
   * A one-line description of what an async platform call was made ON, for a stackless Error whose call site an enricher recorded
   * (async-origin capture: `Target: <video id=...> src=... error=4`). Appended to the `logException` description. Never throws into the report.
   */
  describeTarget?: (error: unknown) => string | undefined;
  /**
   * Called at the public boundary of {@link BugseeClient.logException}, with the value being reported,
   * while the CALLER's frames are still on the stack.
   *
   * That instant is the whole point. A platform holding a debugger (node's opt-in local-variables
   * capture) can look at the scope the report was made FROM — the catch block and everything below it —
   * which no later hook can, because by the time the crash is built those frames have unwound. It runs
   * after every guard that could refuse the report, so a refused report never pays for a pause.
   *
   * Runtime-portable: core defines the seam and never implements one, exactly as it does for
   * {@link FrameEnricher}.
   */
  onReportSite?: (error: unknown) => void;
  /**
   * HOLD a `logException` report of an object before assembly reads it, until the returned promise settles (the browser: until the
   * next task). The application's `catch (e) { logException(e); throw e }` hands the same object to a global detector in the same
   * task, and the detector can only CHANGE the logged report (flip it to `handled: false`, #659; before #659 the window `error` was a
   * crash that UPGRADED it) while assembly has not read it; WebKit runs the queued microtasks before it fires the window `error`
   * event, so without a hold the report was read first and stayed as logged (before #659 the page's crash was filed beside it, round 15).
   * Node passes no hold: its `uncaughtException` ends the process, and its crash upgrade (below) needs none.
   * Held only: a report of an OBJECT, logged as handled. `flush()` and `stop()` (so a page hide, which flushes, and a relaunch) end
   * every hold at once; a hold that rejects, throws or answers a non-promise ends at once too. Runtime-portable: core defines the seam.
   * @internal
   */
  holdLoggedReport?: () => Promise<void>;
  /**
   * Delivers a `notify()` batch (the platform wires this to `BugseeApi.notify`). Without it `notify()` is
   * a silent no-op, as on a build that has no collector transport.
   */
  notifySender?: (items: readonly NotifyItem[]) => Promise<NotifyResult>;
  /** Capture storage backend (disk/IndexedDB on platform tiers). Default in-memory. */
  captureStore?: CaptureStore;
  /** The internal service container (the per-process DI registry). Default a fresh one. */
  services?: ServiceContainer;
  /** Recording window in seconds for the default in-memory store (maxRecordingTime). Default 60. */
  maxRecordingTime?: number;
  /** Scheduler for the capture-store tick; injectable for tests/edge. Default global timers. */
  scheduler?: Scheduler;
  /** Capture-store tick interval in ms (part rotation + cleanup) while launched. Default 1000. */
  tickIntervalMs?: number;
  /** Which capture/detection options are enabled (gates the coordinators). Default: all enabled. */
  isEnabled?: OptionGate;
  /** Launch options passed to each provider's start(options) for per-launch reconfiguration. */
  launchOptions?: OptionsContainer;
  /**
   * The introspectable form of the launch options for `getLaunchOptions()` / `getHostLaunchOptions()`
   * (canonical keys). Never put secrets in here — the platform passes only registered option definitions.
   */
  launchOptionsView?: {
    effective: Readonly<Record<string, unknown>>;
    host: Readonly<Record<string, unknown>>;
  };
  /** Capture-storm rate limit of `logException` (detected reports have their own flood control). Default 100 / 60s. */
  captureRateLimit?: RateLimiterOptions;
  /**
   * The host's RAW `limitDetectedReports` launch value (`boolean | { perSignature, perSignatureWindowMs, maxReports,
   * maxReportsWindowMs }`): the bag's fields tune flood control of detected reports (sliding windows). It is OFF when either
   * this value or the resolved option in `launchOptions` is `false` (default ON); absent here means the defaults.
   */
  detectedReportLimit?: unknown;
  /** Upload pipeline (built by the platform from BugseeApi/BundleUploader); enables flush/stop drain. */
  uploadPipeline?: UploadPipeline;
  /** Plain-text app token (apptoken file); required to build the trigger pipeline. */
  appToken?: string;
  /** Builds the EnvironmentEnvelope at assembly time; required to build the trigger pipeline. */
  getEnvironment?: () => EnvironmentEnvelope;
  /** Bundle archive name generator (default `<random20>.bundle.zip`). */
  bundleFileName?: () => string;
  /**
   * Per-file-type BINARY encoders, threaded into the bundle assembler (`BundleAssemblyContext.fileEncoders`)
   * — a type with an encoder serializes to bytes instead of JSON (e.g. `replay` → gzipped `replay.bin`,
   * registered by `@bugsee/replay` at launch). The SAME object is read by reference each report, so an
   * extension loaded AFTER `createClient` (replay is lazy-loaded) can add its encoder into it. Default none.
   */
  fileEncoders?: BundleAssemblyContext['fileEncoders'];
  /**
   * Per-file-type STREAMING encoders (the replay's `replay.bin`), threaded into the bundle assembler like `fileEncoders` and
   * read by reference each report. A type with one is encoded entry by entry (and clamped/trimmed to the report window by
   * the encoder); it wins over `fileEncoders` for the same type. Default none.
   */
  streamEncoders?: BundleAssemblyContext['streamEncoders'];
  /**
   * Where a report's zip is written while it is built (a node temp file, a Blob). Default: memory, and the bundle then carries
   * plain bytes exactly as before; any other sink makes `Bundle.body` a {@link BundleBody} the upload owns.
   */
  bundleSink?: BundleAssemblyContext['sink'];
  /** Trigger pipeline override; when omitted, built from uploadPipeline + appToken + getEnvironment. */
  triggerPipeline?: TriggerPipeline;
  /**
   * Capture-recovery marker hook: a durable marker store + this launch's capture generation. When set,
   * each report persists a pending marker (tagged with the generation) BEFORE assembly and clears it on
   * settle — so an incident that beats the bundle assembly is rebuilt next launch from the durable
   * capture chunks. Omitted = no recovery markers (e.g. in-memory store / recovery disabled).
   */
  reportMarkers?: { store: ReportMarkerStore; generation: number };
  /**
   * Report-time snapshot sources (the browser DOM viewtree, a screenshot on platforms that have one).
   * Each is PULLED once per LIVE report at bundle assembly, with the assembly-time wall clock
   * (`clock.wallNow()`), and its entries are APPENDED to their file type in the drained capture map (so
   * e.g. a `viewtree` entry lands in the bundle). Appended AFTER any drained entries with no timestamp
   * re-sort — correct for a dedicated type like `viewtree` (its own file, one entry); a source that
   * emitted into a rolling-buffer type (log/events) would therefore land last regardless of its stamp.
   * A throwing source is isolated (→ onError) and the report still uploads. NOT used by capture-recovery
   * (a next-launch DOM is not the incident's), so a recovered bundle carries no snapshot. Default none.
   */
  reportSnapshots?: readonly ReportSnapshotSource[];
  /**
   * The active-request context provider. When present, the capture
   * aggregator stamps each entry's payload with the active context's correlation ids (contextId + trace
   * ids), and it is registered as a container service (ContextProviderToken) for process-wide resolution.
   * Absent (default) → no stamping; behavior is byte-identical to today for non-adapter users.
   */
  contextProvider?: ContextProvider;
  /**
   * The process carrier host (default none). When given, PROCESS-level state lives on it, so it outlives a
   * single client and `relaunch()` (which builds a new client) keeps it: the lifecycle listener and
   * the blackout state. Without it both stay private to this client.
   */
  carrier?: object;
  /**
   * The host's lifecycle listener (the `lifecycleEventsListener` launch option), installed at creation —
   * before `launch()` can emit Launching — so the application observes the whole launch. Same as calling
   * `setLifecycleEventsListener` first; on a carrier it applies to every later client too.
   */
  lifecycleEventsListener?: LifecycleEventsListener;
  /**
   * Whether `launch()` may start this client again after `stop()`. Default `true` (the bare kernel). The
   * platform composition roots pass `false`: their `stop()` tears down what the platform armed (exit and
   * signal handlers, heartbeat, server instrumentation, page-hide flush, the carrier slot), and a bare core
   * restart would bring capture back WITHOUT any of it (a live instance judged dead, two clients per
   * process). A refused `launch()` reports through `onError` and changes nothing; build a new client with the
   * platform's `launch(appToken)` / `relaunch()` instead.
   */
  restartable?: boolean;
  /**
   * Internal error sink. Receives provider-start failures (so launch() never throws) and
   * hub-listener / operation-observer failures. Platform tiers wire this to debug.warn. Default no-op.
   */
  onError?: (error: unknown) => void;
}

/** The global state a report is described by: snapshotted once, at submit, and read by both the
 *  recovery marker and the bundle so the two can never describe the same incident differently. The user identifier is not part of
 *  it: it becomes the report's own email before `before` runs (`populateEmail`), so the report carries it. */
interface ReportIdentity {
  attributes: Record<string, AttributeValue>;
}

/** What a report is built from: the rolling capture as an entry stream (with the time range it covers) and the report-time extras. */
interface ExportedCapture {
  readonly source: CaptureEntryStream;
  readonly extras: ReadonlyMap<FileType, readonly CaptureDataEntry[]>;
}

// Defined (`true`) only by the injected WebView build (#923). Its host takes the reports and it persists nothing, so the notify
// relay, the report pipeline built here and the recovery markers never run there: the define lets the minifier drop them. Read
// with `typeof` only, and only as a boolean: every other build leaves the name undeclared, where a page element with that id would
// otherwise answer for it.
declare const __BUGSEE_INJECTED_WEBVIEW__: boolean | undefined;

/** An entry source with nothing in it (and no time range), for a report whose capture could not be exported. */
function emptyCapture(): CaptureEntryStream {
  return arrayCapture([], undefined);
}

/** An already-read capture as a re-iterable entry source carrying the time range it was taken for. */
function arrayCapture(
  entries: readonly CaptureDataEntry[],
  timeRange: CaptureEntryStream['timeRange'],
): CaptureEntryStream {
  const stream: CaptureEntryStream = {
    ...(timeRange !== undefined ? { timeRange } : {}),
    next: () => iterator.next(),
    [Symbol.asyncIterator]: () => stream,
  };
  const iterator = (async function* (): AsyncGenerator<CaptureDataEntry, void, undefined> {
    yield* entries;
  })();
  return stream;
}

/** What `applyReportBefore` learns about a request's email on the way through its filters (#335). */
interface EmailProbe {
  /** The request arrived already settled (an earlier pass of the filters: a crash upgrade). */
  settled: boolean;
  /** Its email as `before` was shown it (after the fill-in); filled in by the filters. */
  email: unknown;
}

export function createClient(options: CreateClientOptions = {}): CreatedClient {
  const clock = options.clock ?? createSystemClock();
  const isEnabled = options.isEnabled ?? (() => true);
  const userOnError = options.onError ?? (() => {});
  // The ONE sink every diagnostic goes through. The application's callback may throw, and the sites run on
  // the application's own paths (a logException, an upload, a filter, a timer, a promise callback): a
  // throw there would reach the application, become an unhandled rejection, or skip the bookkeeping that
  // follows the call (a flood-control note still owed). Reporting a failure must never become one, so
  // there is no raw use of the callback anywhere in the client. An `async` callback that rejects is absorbed the same way: an unhandled
  // rejection in the host is a crash under `--unhandled-rejections=strict`.
  const onErrorSafe = (error: unknown): void => reportGuarded(userOnError, error);
  const onError = onErrorSafe;
  // The internal service container (the "BugseeInternal" — the per-process DI registry). It starts out
  // empty; the hand-wired seams migrate into it as registered services.
  const services = options.services ?? createServiceContainer();
  // Redaction filters: the first real service. The facade's set* mutate this store; the
  // capture pipeline reads the same instance via the container (getFilters). Registered eagerly so a
  // pipeline resolve always finds it once a client exists.
  const filters = createFilterStore(onError);
  const processCarrier = options.carrier;
  // The route/view the application reports: carrier-shared, so the platform's `route` / `view` trace producer reads the same.
  const screenTracker = screenTrackerFor(processCarrier, onError);
  const lifecycle = createLifecycleEmitter(
    onError,
    processCarrier !== undefined ? getCarrierLifecycleSlot(processCarrier) : undefined,
  );
  // Own property only: a page that plants `lifecycleEventsListener` on `Object.prototype` must not be handed
  // the lifecycle stream through an options bag that simply omits it.
  if (
    ObjectHasOwn(options, 'lifecycleEventsListener') &&
    options.lifecycleEventsListener !== undefined
  ) {
    lifecycle.set(options.lifecycleEventsListener);
  }
  // Requests whose bundle was assembled: only these have an upload to report on (a vetoed report, a
  // failed assembly or an injected trigger pipeline that never assembles must not emit upload events).
  const assembledReports = new WeakSet<ReportingRequest>();
  services.addService(defineService(FiltersToken, () => filters));
  const rateLimiter = createRateLimiter(clock, options.captureRateLimit);
  const environment = createEnvironment();
  const operations = createOperationDispatcher(onError);
  // One store, two directions: the aggregator writes (serialize + route), the exporter reads
  // (drain + deserialize) at trigger time. The default in-memory store shares the Client's clock and
  // recording window so entries and the time-based retention agree on "now".
  const captureStore =
    options.captureStore ??
    createMemoryCaptureStore({
      clock,
      maxRecordingTimeMs: (options.maxRecordingTime ?? 60) * 1000,
    });
  // The resolved store (platform override or default) is a container service — resolvable process-wide
  // via getService(CaptureStoreToken), alongside transport/filters (DI).
  services.addService(defineService(CaptureStoreToken, () => captureStore));
  services.addService(defineService(ClockToken, () => clock));
  // The blackout state: visual providers read it (and subscribe to its changes) via the container, so the
  // kernel never has to know which of them are visual. `client.getService(BlackoutToken).onChange` is the
  // internal subscription the lifecycle events (BlackoutStarted/Ended) hang off.
  // The state is process-level when a carrier is given: a relaunch builds a NEW client and must not
  // silently end a blackout the application asked for. It starts in the carried state, silently.
  const blackout: BlackoutState = createBlackoutState(
    onErrorSafe,
    processCarrier !== undefined && getCarrierBlackout(processCarrier),
  );
  services.addService(defineService(BlackoutToken, () => blackout));
  // Who may change the PROCESS-wide blackout: the newest client created or launched on the carrier. An
  // older handle (stopped, or replaced by a relaunch) would otherwise clear the flag under the live client,
  // so the next relaunch would start un-dark. A client without a carrier is its own owner.
  const blackoutOwner: CarrierBlackoutOwner = {
    start: () => {
      if (launched) {
        blackout.start();
      }
    },
    isLaunched: () => launched,
  };
  const ownsBlackout = (): boolean => {
    if (processCarrier === undefined) {
      return true;
    }
    const owner = getCarrierBlackoutOwner(processCarrier);
    return owner === undefined || owner === blackoutOwner;
  };
  if (processCarrier !== undefined) {
    claimCarrierBlackoutOwner(blackoutOwner, processCarrier);
  }
  let blackoutStartedOwed = false; // see InternalBugseeClient.deferBlackoutStarted
  blackout.onChange((active) => {
    if (processCarrier !== undefined && ownsBlackout()) {
      setCarrierBlackout(active, processCarrier);
    }
    // A silent change (a launch hold, a handshake release) is bookkeeping the application never asked for, and
    // a blackout can only be ENDED while the client is not launched: that clears the carried state
    // quietly, since nothing is being captured for the events to describe.
    if (launched && !blackout.isChangeSilent()) {
      if (blackoutStartedOwed) {
        // The owed announcement is ahead of whatever the application did to the blackout since: an Ended
        // must never be heard for a blackout whose Started was not.
        blackoutStartedOwed = false;
        if (!active) {
          lifecycle.emit(LifecycleEvents.BlackoutStarted);
        }
      }
      lifecycle.emit(active ? LifecycleEvents.BlackoutStarted : LifecycleEvents.BlackoutEnded);
    }
  });
  // The active-request context provider. When injected, the aggregator stamps each
  // entry's correlation ids and the provider is resolvable process-wide; absent → no-op.
  const contextProvider = options.contextProvider;
  if (contextProvider !== undefined) {
    services.addService(defineService(ContextProviderToken, () => contextProvider));
  }
  const captureAggregator = createCaptureAggregator(captureStore, {
    onError,
    ...(contextProvider !== undefined ? { getContext: () => contextProvider.getCurrent() } : {}),
  });
  // The request context captured at report-SUBMIT time (synchronously, while the request's async context
  // is still active), keyed by the report's request object. Read at ASSEMBLY time — which the trigger
  // pipeline runs detached/queued, after the originating async context is gone — so the report reflects
  // the request it fired in, not whatever is active when assembly happens to run. The WeakMap entry is
  // collected with the request (no manual cleanup, no leak).
  // It is a SNAPSHOT (round 20): plain values read once, guarded, at submit (snapshotRequestContext), never the application's object.
  const reportContexts = new WeakMap<ReportingRequest, RequestContextSnapshot>();
  // The GLOBAL attributes + user identifier as they stood at report-SUBMIT time, keyed by the report's
  // request object — the same detached-assembly problem `reportContexts` solves, for the same reason.
  // Assembly is queued behind the capture drain and any report snapshots, so reading the Environment
  // there reads whatever the app has done to it since: `logException(e)` followed by
  // `clearAllAttributes()` shipped an empty `manifest.attrs`, and the recovery marker — which has always
  // snapshotted at submit — described the same incident differently from its own live upload.
  const reportIdentity = new WeakMap<ReportingRequest, ReportIdentity>();
  // The id a SUBMISSION is KEYED by: its recovery marker and its durable-queue blob are FILES named by it, and the lifecycle events
  // carry it. It is the client's own, fresh for every submission (`submitReport` sets it), and never the request's own `id`: that one
  // is not unique (two Electron renderers forward the same one; a `before` returns a fixed one; a provider fires one object twice; the
  // next launch reuses it), and two submissions sharing a key shared ONE marker, which the first to settle removed while the other was
  // still in flight. It may be missing or a path (`../x`) too.
  const submissionKeys = new WeakMap<ReportingRequest, string>();
  const reportIdOf = (request: ReportingRequest): string => {
    let key = submissionKeys.get(request);
    if (key === undefined) {
      key = idempotencyKeyOf(request) ?? generateReportId();
      submissionKeys.set(request, key);
    }
    return key;
  };
  // Every request object ever submitted: one submitted AGAIN (in flight or not) goes on as a copy, so each submission has its own key
  // and state, and a settled one's key, which its retained durable-queue blob may still be named by, is never reused.
  const submittedRequests = new WeakSet<ReportingRequest>();
  /**
   * `request` as a submission of its own: one ALREADY submitted (a detector firing one object twice, a `before` returning a fixed object)
   * is copied with a report of its own BEFORE flood control writes into it, so the note and count of this submission never overwrite those
   * of the earlier one still waiting to send (an Electron renderer forwards the count it reads when it finally sends). The copy's
   * description is the one the object had before flood control wrote the earlier submission's note into it: that note is not this one's.
   */
  const descriptionsBeforeNote = new WeakMap<ReportingRequest, string | undefined>();
  const ownSubmission = (request: ReportingRequest): ReportingRequest => {
    if (!submittedRequests.has(request)) return request;
    const copy = resubmissionOf(request);
    if (emailSettled(request)) settleEmail(copy); // the copy keeps the email decision (#335)
    carryAttributeDecision(request, copy); // and what the handlers decided about the attributes
    if (descriptionsBeforeNote.has(request)) {
      copy.report.description = descriptionsBeforeNote.get(request);
    }
    return copy;
  };
  /** `request` as a marker stores it: keyed by `id`. */
  const keyedBy = (request: ReportingRequest, id: string): ReportingRequest =>
    request.id === id ? request : { ...request, id };
  // The handler's `after` as it stood at submit: the handler that ran `before` is the one that runs `after`,
  // even if the app replaces it while the report waits for assembly.
  const reportAfter = new WeakMap<ReportingRequest, NonNullable<ReportHandler['after']>>();
  const noAfter: NonNullable<ReportHandler['after']> = () => {}; // an explicit "no after" for one pairing
  // The report logException submitted for a thrown object, so a crash detector that meets the same object can
  // UPGRADE it (upgradeToCrash) instead of filing a second report; and the reports whose assembly has begun
  // reading them, after which an upgrade would no longer reach the bundle.
  // A `Veto`: this client VETOED its report(s) of the object, of the types it holds; absent: not this client's.
  const takenReports = new WeakMap<object, ReportingRequest | Veto>();
  const assemblyStarted = new WeakSet<ReportingRequest>();
  // The logged reports to hold before assembly (`holdLoggedReport`), each with the release count when it was logged, and the release
  // of every hold now running. A release (flush, stop) ends the running holds AND every report logged before it that has not reached
  // assembly yet (the pipeline assembles one at a time: the second report of two would otherwise start its hold after the flush).
  const heldReports = new WeakMap<ReportingRequest, number>();
  const holds = new Set<() => void>();
  let releases = 0;
  let releasingHolds = false;
  const releaseHolds = (): void => {
    // Not re-entrant: a release hands a report on synchronously, which runs the application's `after`, which may flush(). The nested
    // flush releases nothing (and must not bump `releases`, or a report it logged would skip the hold); what it logged stays held
    // for the next release.
    if (releasingHolds) return;
    releasingHolds = true;
    try {
      releases += 1;
      for (const release of [...holds]) release();
    } finally {
      releasingHolds = false;
    }
  };
  /** The hold of `request`, once: `undefined` when it is not held. Ends when the platform's hold settles, or at a release. */
  const holdOf = (request: ReportingRequest, onEnd?: () => void): Promise<void> | undefined => {
    const hold = options.holdLoggedReport;
    const loggedAt = heldReports.get(request);
    heldReports.delete(request);
    if (hold === undefined || loggedAt !== releases) return undefined; // not held, or released since it was logged
    return new Promise<void>((resolve) => {
      const release = (): void => {
        if (holds.delete(release)) {
          onEnd?.(); // synchronously, so a release (flush, stop) hands the report on in the same turn
          resolve();
        }
      };
      holds.add(release);
      try {
        Promise.resolve(hold()).then(release, release);
      } catch {
        release();
      }
    });
  };
  const derivedAtSubmit = new WeakSet<ReportingRequest>();
  // The report in flight for each DETECTED request (the one a detector built and handed to the sink): what a detector's later
  // upgrade-only request (`ReportingRequestInit.upgradeOf`) reaches, also for a thrown value the dedup cannot key (a string).
  const filedFor = new WeakMap<ReportingRequest, ReportingRequest>();
  const upgrading = new WeakSet<ReportingRequest>(); // an upgrade decision is open (its filters are running)
  /** `attributes` without the keys in `keys`. */
  const without = <V>(
    attributes: Record<string, V>,
    keys: readonly string[],
  ): Record<string, V> => {
    if (keys.length === 0) return attributes;
    const omit = new Set(keys);
    return ObjectFromEntries(ObjectEntries(attributes).filter(([key]) => !omit.has(key)));
  };
  const liveIdentity = (): ReportIdentity => ({ attributes: environment.getAllAttributes() });
  /** The request context assembly reads (its id, trace and attributes) without its user: that is the report's email already. */
  const withoutUser = ({
    user: _user,
    ...context
  }: RequestContextSnapshot): RequestContextSnapshot => context;
  // The capture-pipeline deps every provider gets once at registration (Android
  // BugseeCaptureDataProviderInit) — the data-plane subset of the Client, minus its registration seams.
  const captureProviderInit: CaptureProviderInit = { operations, captureAggregator };
  const captureCoordinator = createCaptureCoordinator(captureProviderInit, onError);
  const launchOptions = options.launchOptions ?? createOptionsContainer();
  // Launch options that arrive as untrusted strings are normalised once, here, with a warning: a typo
  // ('urgent', 'warn') must not leave a report with no severity or silently change what is captured.
  const logsLevelOption = launchOptions.get<unknown>(BugseeOption.CaptureLogsLevel, 'verbose');
  const logsLevel = parseLogLevelName(logsLevelOption) ?? 'verbose';
  if (parseLogLevelName(logsLevelOption) === undefined) {
    onError(
      new Error(
        `captureLogsLevel must be one of error | warning | info | debug | verbose (got ${String(logsLevelOption)}); using verbose`,
      ),
    );
  }
  const resolvePriority = (
    key: string,
    friendly: string,
    fallback: 'blocker' | 'high',
  ): SeverityName => {
    const configured = launchOptions.get<unknown>(key, fallback);
    const parsed = parseSeverityName(configured);
    if (parsed === undefined) {
      onError(
        new Error(
          `${friendly} must be one of verylow | low | medium | high | critical | blocker (got ${String(configured)}); using ${fallback}`,
        ),
      );
    }
    return parsed ?? fallback;
  };
  const crashPriority = resolvePriority(
    BugseeOption.ReportingDefaultCrashPriority,
    'reportDefaultCrashPriority',
    'blocker',
  );
  const errorPriority = resolvePriority(
    BugseeOption.ReportingDefaultErrorPriority,
    'reportDefaultErrorPriority',
    'high',
  );
  // Android applies `ReportingDefaultBugPriority` to every bug report (an upload, a shake, the report
  // dialog), so it is applied here for every platform, not only the browser dialog.
  const bugPriority = resolvePriority(
    BugseeOption.ReportingDefaultBugPriority,
    'reportDefaultBugPriority',
    'high',
  );
  const detectionCoordinator = createDetectionCoordinator(onError);
  const extensionRegistry = createExtensionRegistry();
  const scheduler = options.scheduler ?? defaultScheduler;
  services.addService(defineService(SchedulerToken, () => scheduler));
  const tickIntervalMs = options.tickIntervalMs ?? 1000;
  let launched = false;
  // True once stop() has run (until a re-launch): manual captures that upload become no-ops.
  // Distinct from `!launched` so capturing BEFORE the first launch is unaffected.
  let stopped = false;
  // True from stop() until its upload drain settles (BugseeStatus.Stopping).
  let stopping = false;
  // True from launch() until providers are started (BugseeStatus.Launching).
  let launching = false;
  // Bumped by every launch(), stop() and kill: a drain that finishes after a newer transition is STALE and
  // must not emit Stopped, suspend the notify relay or clear `stopping` for the launch that replaced it.
  let generation = 0;
  // Permanent kill-state: set when a report comes back with the collector's KILL_SDK
  // verdict (code 99099) — the app token has been switched OFF at the server. All capture goes no-op,
  // capture+detection halt, onError fires ONCE. An INVALID app token is a different thing entirely: it
  // classifies as `permanent` (drop this bundle) and leaves the client recording.
  let killed = false;
  let tickTimer: unknown = null;
  // Captures frozen by `prepareUpload`, keyed by the request they will be sent with (see assemble).
  const frozenCaptures = new WeakMap<ReportingRequest, Promise<ExportedCapture>>();
  let openCapture: (owner?: string) => Promise<ExportedCapture> = async () => ({
    source: emptyCapture(),
    extras: new Map(),
  });

  // The capture a report dialog holds from the moment it opened: read out in full NOW (the snapshot is released as soon as
  // it is read, so an abandoned dialog pins nothing), with the time range the snapshot covered.
  const freezeCapture = async (owner?: string): Promise<ExportedCapture> => {
    const { source, extras } = await openCapture(owner);
    const entries: CaptureDataEntry[] = [];
    // (A read that fails ends the stream, which releases its snapshot itself.)
    for await (const entry of source) {
      entries.push(entry);
    }
    return { source: arrayCapture(entries, source.timeRange), extras };
  };

  // Build the trigger pipeline from the report assembler when its inputs are present (unless an
  // override is injected). assemble reads the exporter drain + the live environment/attributes.
  const { uploadPipeline, appToken, getEnvironment } = options;
  // `notify()`. The window is read once: a non-number, negative or non-finite value is treated as the
  // default 0 rather than reported, because a typo here only changes batching, never what is sent.
  const notifyDelayOption = launchOptions.get<unknown>(BugseeOption.NotifyFlushDelay, 0);
  const notifyFlushDelayMs =
    typeof notifyDelayOption === 'number' &&
    NumberIsFinite(notifyDelayOption) &&
    notifyDelayOption > 0
      ? MathFloor(notifyDelayOption)
      : 0;
  const notifyRelay =
    typeof __BUGSEE_INJECTED_WEBVIEW__ === 'boolean' || options.notifySender === undefined
      ? undefined
      : createNotifyRelay({
          send: options.notifySender,
          clock,
          flushDelayMs: notifyFlushDelayMs,
          onError: onErrorSafe,
          // A batch still in a request when relaunch() took the queue, failing later.
          onHandBack: (items) => handBackNotify(items),
          // The relay's own `403 KillSdk` verdict switches the SDK off exactly like a report's.
          onKill: () =>
            enterKillState(
              new BugseeError('Notification relay: the SDK has been disabled by the server', 403, {
                fatal: true,
              }),
            ),
          snapshot: () => {
            let builtEnvironment: EnvironmentEnvelope | undefined;
            try {
              builtEnvironment = getEnvironment?.();
            } catch (error) {
              onError(error); // the message still goes out, without the device block
            }
            return {
              userIdentifier: environment.getUserIdentifier(),
              attributes: environment.getAllAttributes(),
              ...(builtEnvironment !== undefined ? { environment: builtEnvironment } : {}),
            };
          },
        });
  // The platform's assembled upload orchestrator, when present, is also a container service (DI).
  if (uploadPipeline !== undefined) {
    services.addService(defineService(UploadPipelineToken, () => uploadPipeline));
  }
  // relaunch() hands what the old client could not deliver (an offline notify() queue) to the client it builds
  // The decision is taken when stop() is CALLED (`getCarrierRelaunching` is true only for the stop that
  // relaunch() itself issues), never when the drain finishes: a slow old stop can settle after the new client
  // is up. Where the items go, in order: the client that has already adopted (it registered as the carrier's
  // adopter), else the carrier backlog its launch() will drain. A plain stop() keeps nothing on the carrier,
  // which sits on `globalThis` and would otherwise hold user-identifying notifications for a process that never
  // relaunches.
  const notifyOwner = {};
  /** The carrier's failed-relaunch counter when the handing-over stop() was issued. */
  let handoverEpoch = 0;
  const handBackNotify = (items: NotifyItem[]): void => {
    if (processCarrier === undefined || items.length === 0) {
      return;
    }
    if (getCarrierRelaunchEpoch(processCarrier) !== handoverEpoch) {
      // The relaunch attempt this hand-over belonged to failed: nobody will adopt these.
      onErrorSafe(
        new Error(
          `notify: dropped ${items.length} notification(s); the relaunch they were handed to failed`,
        ),
      );
      return;
    }
    const carrier = getCarrier(processCarrier);
    const adopter = carrier.notifyAdopter;
    if (adopter !== undefined && adopter.owner !== notifyOwner) {
      adopter.adopt(items);
    } else {
      carrier.notifyBacklog = [...(carrier.notifyBacklog ?? []), ...items];
    }
  };
  const stashNotifyBacklog = (): void => {
    if (notifyRelay !== undefined) {
      handBackNotify(notifyRelay.take());
    }
  };
  const adoptNotifyBacklog = (): void => {
    if (processCarrier === undefined || notifyRelay === undefined) {
      return;
    }
    const carrier = getCarrier(processCarrier);
    carrier.notifyAdopter = { owner: notifyOwner, adopt: (items) => notifyRelay.adopt(items) };
    if (carrier.notifyBacklog !== undefined) {
      const backlog = carrier.notifyBacklog;
      carrier.notifyBacklog = undefined;
      notifyRelay.adopt(backlog);
    }
  };
  let triggerPipeline = options.triggerPipeline;
  if (
    typeof __BUGSEE_INJECTED_WEBVIEW__ !== 'boolean' &&
    triggerPipeline === undefined &&
    uploadPipeline &&
    appToken !== undefined &&
    getEnvironment
  ) {
    const captureExporter = createCaptureExporter(captureStore, undefined, onError);
    // The captured data for a report: a STREAM over the store's snapshot (taken now, released when the export ends) plus the
    // report-time snapshot sources (e.g. the DOM viewtree), gathered here. Used LIVE at assembly, and EARLY by
    // `prepareUpload` (which materializes it) so the dialog's report is the moment it was opened, not the moment Send was
    // pressed.
    //
    // Scope the snapshot to the TENANT that faulted. On a multi-tenant isolate (Cloudflare Durable Objects) an unscoped one
    // would put every other tenant's capture into this bundle — the leak proven on real workerd. `owner` is undefined
    // everywhere else, where the partitioned store is a no-op and this is byte-identical to an unscoped snapshot.
    const gatherSnapshots = async (): Promise<Map<FileType, CaptureDataEntry[]>> => {
      const extras = new Map<FileType, CaptureDataEntry[]>();
      // Each source is isolated: a throw goes to onError and the report still uploads (a missing snapshot must never
      // block delivery).
      if (options.reportSnapshots !== undefined) {
        const snapshotAt = clock.wallNow();
        for (const source of options.reportSnapshots) {
          try {
            for (const entry of await source(snapshotAt)) {
              const existing = extras.get(entry.type);
              if (existing !== undefined) {
                existing.push(entry);
              } else {
                extras.set(entry.type, [entry]);
              }
            }
          } catch (error) {
            onError(error);
          }
        }
      }
      return extras;
    };
    openCapture = async (owner?: string): Promise<ExportedCapture> => {
      // Let providers make their window honest BEFORE it is frozen (a throttled/frozen tab ran none of their timers); the
      // window is the span the snapshot will cover. Isolated: a failing provider never blocks the report. What they RETURN
      // rides along as report-time extras (never trimmed by the store's own range, which is read from a separate clock).
      const windowEnd = clock.wallNow();
      const prepared = captureCoordinator.prepareSnapshot({
        start:
          windowEnd -
          launchOptions.get<number>(BugseeOption.Duration, options.maxRecordingTime ?? 60) * 1000,
        end: windowEnd,
      });
      const stream = captureExporter.stream(owner !== undefined ? { owner } : undefined);
      // Never throws (each source is isolated and `onError` is guarded), so the pinned snapshot always reaches the
      // assembler, which releases it.
      const extras = await gatherSnapshots();
      for (const entry of prepared) {
        const existing = extras.get(entry.type);
        if (existing !== undefined) {
          existing.push(entry);
        } else {
          extras.set(entry.type, [entry]);
        }
      }
      return { source: stream, extras };
    };
    const assemble = async (request: ReportingRequest): Promise<Bundle> => {
      const reportId = reportIdOf(request);
      lifecycle.emit(LifecycleEvents.BeforeReportAssembled, { reportId });
      let bundle: Bundle;
      try {
        bundle = await assembleReport(request);
      } catch (error) {
        assemblyStarted.add(request); // nothing ships for it: a crash detector must file its own crash
        lifecycle.emit(LifecycleEvents.ReportAssemblyFailed, { reportId, error });
        throw error;
      }
      assembledReports.add(request);
      lifecycle.emit(LifecycleEvents.AfterReportAssembled, { reportId });
      // The assembled bundle goes straight to the upload pipeline from here.
      lifecycle.emit(LifecycleEvents.BeforeReportUploaded, { reportId });
      return bundle;
    };
    const assembleReport = async (request: ReportingRequest): Promise<Bundle> => {
      // Scope the drain to the TENANT that faulted. On a multi-tenant isolate (Cloudflare Durable
      // Objects) an unscoped drain would put every other tenant's capture into this bundle — the leak
      // proven on real workerd. `owner` is undefined everywhere else,
      // where the partitioned store is a no-op and this is byte-identical to an unscoped drain.
      const reportContext = reportContexts.get(request);
      // A prepared upload carries the capture it froze; anything else drains live. A frozen capture that
      // could not be read falls back to the live one — a stale-but-present report beats none.
      const frozen = frozenCaptures.get(request);
      const capture =
        (frozen !== undefined ? await frozen.catch(() => undefined) : undefined) ??
        (await openCapture(reportContext?.owner));
      try {
        return await buildReport(request, capture, reportContext);
      } catch (error) {
        // The live snapshot stays pinned until its stream ends, and an unread stream never runs its own cleanup: close it
        // when anything between opening it and handing it to the assembler throws.
        await capture.source.return?.();
        throw error;
      }
    };
    const buildReport = async (
      request: ReportingRequest,
      capture: ExportedCapture,
      reportContext: RequestContextSnapshot | undefined,
    ): Promise<Bundle> => {
      // ReportHandler.after (Android `onAfterReportCreated`): the report exists and `before` has had its say;
      // assembly has not started. The handler may still mutate the request (labels, attributes,
      // attachments) and the bundle below carries the result. Reaching here is what "created" means, so a
      // veto, a missing pipeline, a queue overflow and a failed capture drain never call it.
      const held = holdOf(request); // a logged report: one turn for a detection of the same task to upgrade it (a crash) or flip it unhandled (holdLoggedReport)
      if (held !== undefined) await held;
      assemblyStarted.add(request); // from here the report is being read: too late to upgrade it
      const afterHandler = reportAfter.get(request) ?? reportHook('after');
      const beforeAfter = afterHandler !== undefined ? reportChangeSignature(request) : undefined;
      // What is assembled: the request as `after` left it, or (when it broke what assembly needs) neutralized like a broken `before`.
      const afterSent = runReportAfter(request, afterHandler);
      // Read ONCE, guarded, into plain objects (round 18): a `before` that kept the request may have edited it since (a revoked Proxy, a
      // throwing getter); the marker and the bundle are both written from this one read. What could not be read is told by assembly.
      const sent = readableRequest(afterSent);
      // Read again HERE, as the identity below is: a crash upgrade may have settled the attributes since `assembleReport` took it (the
      // drain it awaited is where a handler installed in the meantime decides them).
      const captured = reportContexts.get(request) ?? reportContext;
      // Submit-time identity (see reportIdentity). Absent only on a hypothetical assembly that did not
      // come through submitReport, where reading the Environment live is the previous behaviour and a
      // strictly better degrade than shipping no attributes at all.
      const identity = reportIdentity.get(request) ?? liveIdentity();
      // What `after` just changed is part of the report, so it belongs in the recovery marker too.
      // The marker is written at SUBMIT, before assembly - the crash-safety point - and `after` runs at
      // assembly, so it is REPLACED here (same id) rather than the handler being run earlier, which would
      // change when `after` fires for a refused or failed report. The remaining difference is a crash in the
      // window between submit and this point, which recovers the report as `before` left it.
      // Only when `after` actually changed the request (its source included): an unreadable one counts as changed.
      // A rewrite that fails REMOVES the marker (round 14): the one written at submit holds what `after` may have scrubbed, and the
      // next launch would upload it. The incident is then no longer recoverable after a crash, which is the lesser loss.
      const afterSignature =
        afterHandler !== undefined ? reportChangeSignature(request) : undefined;
      if (
        afterHandler !== undefined &&
        (beforeAfter === undefined ||
          afterSent !== request ||
          beforeAfter !== afterSignature ||
          // An over-limit attachment is signed by its length alone, so an equal-length edit of it compares equal: never "unchanged" (#809).
          signatureHasOverLimit(afterSignature as string))
      ) {
        rewriteMarker(request, identity, sent);
      }
      // Stamp the incident's id onto the bundle (frame-local, for the durable queue) AND onto `request.json` as `idempotency_key`
      // (#708: the collector deduplicates a repeated create-issue on it). The durable queue writes it into its frame header, which is the only thing that later lets
      // recovery tell "this staged blob IS the incident that marker is still holding open" from "this
      // staged blob is an incident nothing has uploaded yet". See IdentifiedBundle.
      // The email is the report's own (populated before `before` from the request-context user or the user identifier, see
      // `populateEmail`): assembly never fills one in, so an email a handler removed stays removed.
      const assembled = await assembleWithFallback(sent, capture, {
        appToken,
        environment: getEnvironment(),
        attributes: identity.attributes,
        userIdentifier: null,
        idempotencyKey: reportIdOf(request),
        clock,
        onError: onErrorSafe,
        defaultSeverities: { crash: crashPriority, error: errorPriority, bug: bugPriority },
        ...(captured !== undefined ? { requestContext: withoutUser(captured) } : {}),
        ...(options.bundleFileName !== undefined ? { fileName: options.bundleFileName } : {}),
        ...(options.fileEncoders !== undefined ? { fileEncoders: options.fileEncoders } : {}),
        ...(options.streamEncoders !== undefined ? { streamEncoders: options.streamEncoders } : {}),
        ...(options.bundleSink !== undefined ? { sink: options.bundleSink } : {}),
        // Host-friendly assembly (#519 the page, #738 the server's loop), for everything but a crash: a crash's report is the one the page may not outlive, so
        // its OWN assembly is never sliced (it still queues behind a report already assembling). The read yields only between entries, and the capture it reads is already frozen.
        ...(scheduler.yield !== undefined && sent.report.type !== 'crash'
          ? { yieldToMain: urgency.yieldOf(scheduler) }
          : {}),
      });
      const bundle: IdentifiedBundle = {
        request: assembled.request,
        fileName: assembled.fileName,
        // The default (memory) sink keeps handing out plain bytes, as every assembler did; any other sink's body is
        // passed on for the upload to own.
        body: assembled.body.peek() ?? assembled.body,
        reportId: reportIdOf(request),
      };
      return bundle;
    };
    // Build the bundle from the capture. A failure of the export itself (the sink cannot write, the snapshot cannot be
    // read) must cost the DATA, not the report: the request, manifest and crash still ship, with the failure reported.
    const assembleWithFallback = async (
      request: ReportingRequest,
      capture: ExportedCapture,
      context: BundleAssemblyContext,
    ): Promise<Awaited<ReturnType<typeof assembleBundleStream>>> => {
      // What the first attempt told (request.json's field fixes, a dropped attachment) is told again by the retry, which builds the same
      // request.json and members: told once.
      const told = new Set<string>();
      // Guarded (a told value can be the application's, round 21) and on the WHOLE message (round 22: cut at 1,024 characters, two
      // different long tells were one).
      const text = (error: unknown): string => messageKey(error);
      const first: BundleAssemblyContext = {
        ...context,
        onError: (error) => {
          told.add(text(error));
          context.onError?.(error);
        },
      };
      try {
        return await assembleBundleStream(request, capture.source, first, capture.extras);
      } catch (error) {
        onErrorSafe(error);
        // Not through the same sink: when the sink is what failed (an unwritable export dir, a full disk) the retry must
        // not fail the same way. Memory always works, and the report is small without its rolling capture (the report-time extras are already in memory and stay).
        const { sink: _failed, ...inMemory } = context;
        const retry: BundleAssemblyContext = {
          ...inMemory,
          onError: (problem) => {
            if (!told.has(text(problem))) context.onError?.(problem);
          },
        };
        return await assembleBundleStream(request, emptyCapture(), retry, capture.extras);
      }
    };
    triggerPipeline = createTriggerPipeline({ assemble, uploadPipeline });
  }

  // The worker's Android path caps the exception domain at 150 characters; never leave a lone surrogate behind.
  const MAX_DOMAIN_LENGTH = 150;
  const capDomain = (domain: string, sink: (error: unknown) => void): string => {
    if (domain.length <= MAX_DOMAIN_LENGTH) {
      return domain;
    }
    sink(
      new Error(
        `logException: \`domain\` is longer than ${MAX_DOMAIN_LENGTH} characters; truncated`,
      ),
    );
    const last = domain.charCodeAt(MAX_DOMAIN_LENGTH - 1);
    return domain.slice(
      0,
      last >= 0xd800 && last <= 0xdbff ? MAX_DOMAIN_LENGTH - 1 : MAX_DOMAIN_LENGTH,
    );
  };

  // Build, filter and submit a report someone explicitly asked for (`upload` / a prepared upload).
  // Never throws: an upload the app asked for fails soft (ok:false, told), and its options are read once, guarded (round 18).
  const sendUpload = (
    givenOptions: InternalUploadOptions | undefined,
    frozen?: Promise<ExportedCapture>,
  ): Promise<UploadResult> => {
    try {
      const { read: uploadOptions, unreadable } = readOptions(givenOptions, UPLOAD_OPTION_KEYS);
      const told = unreadableOptions(
        'upload',
        unreadable,
        UPLOAD_OPTION_KEYS.slice(0, PUBLIC_UPLOAD_OPTIONS),
      );
      if (told !== undefined) onErrorSafe(told);
      const request = createReportingRequest(
        {
          source: {
            type: (uploadOptions.trigger as InternalUploadOptions['trigger']) ?? 'code_upload',
          },
          ...(uploadOptions.summary !== undefined ? { summary: uploadOptions.summary } : {}),
          ...(uploadOptions.description !== undefined
            ? { description: uploadOptions.description }
            : {}),
          ...(uploadOptions.severity !== undefined ? { severity: uploadOptions.severity } : {}),
          ...(uploadOptions.labels !== undefined ? { labels: uploadOptions.labels } : {}),
          ...(uploadOptions.email !== undefined ? { email: uploadOptions.email } : {}),
          ...(uploadOptions.attachments !== undefined
            ? { userAttachments: uploadOptions.attachments }
            : {}),
        } as Parameters<typeof createReportingRequest>[0],
        undefined,
        onErrorSafe,
      );
      const handled = applyReportBefore(request);
      if (handled === null) {
        return Promise.resolve({ ok: false }); // vetoed by the report handler
      }
      return submitReport(handled, frozen);
    } catch (error) {
      onErrorSafe(error);
      return Promise.resolve({ ok: false });
    }
  };

  // In-flight report promises (logException + detection submissions). A report promise resolves
  // only after its full path completes (assemble → enqueue → upload), so flush()/stop() await these
  // to drain reports still ASSEMBLING — which uploadPipeline.flush alone misses (no upload enqueued
  // yet). This is what lets a crash flush-then-exit actually deliver the crash bundle.
  const urgency = createUrgency(); // #750: set while a bounded flush/stop is pending; collapses the report assembly yields
  const pendingReports = new Set<Promise<UploadResult>>();
  const track = (report: Promise<UploadResult>): Promise<UploadResult> => {
    pendingReports.add(report);
    // Settle handler on BOTH outcomes (not .finally, whose returned promise would re-raise a
    // rejection as unhandled): the report pipeline is contractually non-rejecting, but this keeps
    // `track` self-defending so a stray rejection can't surface as an unhandled rejection.
    const forget = (): void => {
      pendingReports.delete(report);
    };
    report.then((result) => {
      forget();
      // Guarded, because the rejection handler beside this one covers `report` REJECTING and not this
      // handler's own throw — so reading a non-conforming result here would surface as precisely the
      // unhandled rejection the comment above says `track` exists to prevent. `uploadPipeline` and the
      // trigger pipeline are injectable seams; neither is guaranteed to answer with an `UploadResult`.
      try {
        // The collector's KILL_SDK verdict on any report trips the kill-state.
        if (result.ok === false && result.error?.fatal === true) {
          enterKillState(result.error);
        }
      } catch (error) {
        onError(error);
      }
    }, forget);
    return report;
  };
  // Start draining in-flight reports (each resolves post-upload) then any directly-enqueued uploads. The
  // returned promise is the REAL drain: it settles when the work does, however long that takes.
  const startDrain = (timeout?: number): Promise<boolean> => {
    releaseHolds(); // a held logged report is assembled now: flush() and stop() (a page hide, a relaunch) wait for nothing
    return Promise.allSettled([...pendingReports])
      .then(async () => {
        // Notifications go out alongside the report uploads; either one still pending makes this false.
        const [uploaded, notified] = await Promise.all([
          uploadPipeline?.flush(timeout) ?? true,
          notifyRelay?.flush() ?? true,
        ]);
        return uploaded && notified;
        // An injected pipeline whose flush rejects must not leave stop() rejecting without ever emitting Stopped.
      })
      .catch(() => false);
  };
  // The pipeline's retry back-offs hold the process until `answer` settles (round 24); a pipeline without `hold`, or whose hold or
  // release throws, delivers as before.
  const whileAwaited = <T>(answer: Promise<T>): Promise<T> => {
    let release: (() => void) | undefined;
    try {
      release = uploadPipeline?.hold?.();
    } catch (error) {
      onError(error); // an injected pipeline's hold: the caller is answered without it
    }
    return answer.finally(() => {
      try {
        release?.();
      } catch (error) {
        onError(error);
      }
    });
  };
  // Give up on `drained` after `timeout` (resolving false) so a hung assemble/upload can't block shutdown;
  // the drain itself keeps running. Resolves true if drained in time.
  //
  // Round 24: for as long as THIS caller awaits (its own timeout included), the pipeline's retry back-offs hold the process; otherwise
  // they do not (a report the host survived kept the process alive ~70 s against an unreachable endpoint). Taken here, at the call,
  // not in the pipeline's flush, which starts only after every report still assembling or uploading has settled.
  const boundDrain = (drained: Promise<boolean>, timeout?: number): Promise<boolean> => {
    if (timeout === undefined) return whileAwaited(drained);
    const deadline = deadlineTimer(timeout);
    const relax = urgency.enter(); // #750: no pacing of report assembly while this deadline is pending
    return whileAwaited(
      Promise.race([drained, deadline.elapsed.then(() => false)]).finally(() => {
        deadline.cancel();
        relax();
      }),
    );
  };
  const drainPending = (timeout?: number): Promise<boolean> =>
    boundDrain(startDrain(timeout), timeout);
  /**
   * After a stop(timeout) gave up (`drained` false — or an unbounded drain reported a failed flush, when every
   * upload has already settled and this is a no-op), stop the uploads RETRYING: their back-off timers (~10 s,
   * ~20 s, ~40 s) otherwise outlived stop() and held a node/bun process open for over a minute after the SDK was
   * stopped. Undelivered bundles stay staged for the next launch, which resumes the pipeline. Skipped when a
   * launch() superseded this stop (`mine` is stale): the pipeline then carries the new life's uploads. stop()'s own
   * verdict is untouched.
   */
  const suspendUploadsIfGivenUp =
    (mine: number) =>
    (drained: boolean): boolean => {
      if (!drained && mine === generation) {
        try {
          uploadPipeline?.suspend?.();
        } catch (error) {
          onErrorSafe(error); // an injected pipeline's suspend must not turn stop() into a rejection
        }
      }
      return drained;
    };
  // The REAL drain of the latest stop(), kept after it settles: a repeat stop() while it is still
  // running, or after a bounded stop() gave up on it, must answer for THAT drain. Answering "drained" at once
  // let a platform mark the instance's data recoverable (node `.stopped`) or release its lock (browser,
  // worker) while the first stop's upload was still going. Cleared by launch().
  let stopDrain: Promise<boolean> | undefined;

  // Halt the live capture machinery (tick + capture/detection coordinators). Shared by stop() and the
  // kill-state; the caller decides whether to also drain pending uploads.
  // Returns the failures (a scheduler that could not cancel the tick, providers whose stop() threw) instead of reporting them: the
  // caller reports them once its own transition is complete, because a host `onError` may call launch() synchronously and that must
  // meet a fully stopped client (both coordinators detached, status settled).
  const haltCapture = (): unknown[] => {
    const failures: unknown[] = [];
    if (tickTimer !== null) {
      const handle = tickTimer;
      tickTimer = null;
      try {
        scheduler.clearInterval(handle);
      } catch (error) {
        // A host scheduler that cannot cancel must not keep the providers running: they are stopped below either way.
        failures.push(error);
      }
    }
    failures.push(...captureCoordinator.stop());
    failures.push(...detectionCoordinator.stop());
    return failures;
  };

  // Enter the permanent kill-state (collector KILL_SDK): fire onError ONCE, then halt capture/detection.
  // Idempotent. Pending uploads are not drained — further uploads on a rejected token are futile.
  const killListeners: Array<() => void> = [];
  const enterKillState = (error: BugseeError): void => {
    if (killed) {
      return;
    }
    killed = true;
    onError(error);
    notifyRelay?.suspend(); // a switched-off SDK sends nothing more, notifications included
    for (const listener of killListeners.splice(0)) {
      neverThrow(listener, onErrorSafe);
    }
    if (launched) {
      // The same transition a stop() makes, announced the same way: Stopping, then Stopped, with the
      // state already settled when each is delivered. There is no drain to wait for.
      generation += 1; // a transition like stop(): any drain started before it is stale
      launched = false;
      launching = false;
      const haltFailures = haltCapture();
      stopping = true;
      lifecycle.emit(LifecycleEvents.Stopping);
      stopping = false;
      lifecycle.emit(LifecycleEvents.Stopped);
      for (const failure of haltFailures) onErrorSafe(failure);
    }
  };

  // The report handler's hooks, read where they are used (an app may still edit its handler), never throwing (round 19: a revoked
  // Proxy set as the handler threw out of every report). A handler that cannot be read, or a hook that is not a function, is no hook,
  // told ONCE per handler.
  const toldHandlers = new WeakSet<object>();
  const reportHook = <K extends 'ignore' | 'before' | 'after'>(
    key: K,
  ): NonNullable<ReportHandler[K]> | undefined => {
    const handler = filters.report;
    if (handler == null) return undefined;
    let hook: unknown;
    try {
      hook = (handler as ReportHandler)[key];
    } catch (error) {
      if (!toldHandlers.has(handler)) {
        toldHandlers.add(handler);
        onErrorSafe(
          new Error(
            `ReportHandler cannot be read (${messageText(error)}): reports are sent without it`,
          ),
        );
      }
      return undefined;
    }
    if (hook == null) return undefined;
    if (typeof hook !== 'function') {
      if (!toldHandlers.has(handler)) {
        toldHandlers.add(handler);
        onErrorSafe(new Error(`ReportHandler.${key} is not a function: it is ignored`));
      }
      return undefined;
    }
    return hook as NonNullable<ReportHandler[K]>;
  };

  /** A filter setter's argument: a function, or null / undefined to clear. Anything else is refused, told (round 19). */
  const acceptedFilter = (method: string, filter: unknown): boolean => {
    if (filter == null || typeof filter === 'function') return true;
    onErrorSafe(
      new Error(
        `${method}: ignoring a filter that is not a function or null (the filter is left as it was)`,
      ),
    );
    return false;
  };
  /** Tells what a public call coerced or dropped, ONCE for the call. */
  const tellProblems = (method: string, problems: readonly string[]): void => {
    if (problems.length > 0) onErrorSafe(new Error(`${method}: ${problems.join('; ')}`));
  };
  /** A `flush` / `stop` timeout: a number of ms normalised for a timer ({@link normalizeTimeout}), else none (told) (round 19: a Symbol or a BigInt rejected the call). */
  const timeoutOf = (method: string, timeout: unknown): number | undefined => {
    if (timeout === undefined) return undefined;
    if (typeof timeout === 'number') return normalizeTimeout(timeout);
    onErrorSafe(
      new Error(`${method}: ignoring a timeout that is not a number (no timeout is applied)`),
    );
    return undefined;
  };

  // `ignoreErrors` (declarative) then `ReportHandler.ignore` (programmatic). Neither can throw out of here.
  const configuredIgnores = launchOptions.get<unknown>(IGNORE_ERRORS_OPTION_KEY, []);
  const ignoredByOption = createReportIgnorer(
    ArrayIsArray(configuredIgnores) ? (configuredIgnores as IgnoreErrorRule[]) : [],
  );
  // `ignoreScriptUrls`: a DETECTED error whose every script frame matches. Decided with `ignoreErrors`, before `ignore` / `before`.
  const configuredScriptUrls = launchOptions.get<unknown>(IGNORE_SCRIPT_URLS_OPTION_KEY, []);
  const ignoredByScriptUrl = createScriptUrlIgnorer(
    ArrayIsArray(configuredScriptUrls) ? (configuredScriptUrls as IgnoreErrorRule[]) : [],
  );
  // A DETECTED error made only of browser-extension frames is the extension's, not the application's (an unreadable stack from a content
  // script lands on every page the user visits). Never for a page that IS an extension (its own code runs under that scheme), and never
  // for an application's own `logException`. Counted; told through `onError` at the 1st, 10th, 100th... drop, never silently.
  const isExtensionPage = (): boolean => {
    const href = (globalThis as unknown as { location?: { href?: unknown } }).location?.href;
    return typeof href === 'string' && isExtensionFile(href);
  };
  const dropsExtensionErrors =
    launchOptions.get<boolean>(IGNORE_EXTENSION_ERRORS_OPTION_KEY, true) && !isExtensionPage();
  // `reportUnhandledRejectionsAsHandled`: an unhandled promise rejection is `handled: false` (still an error report, never a crash) unless set.
  const rejectionsAsHandled = launchOptions.get<boolean>(
    REPORT_UNHANDLED_REJECTIONS_AS_HANDLED_OPTION_KEY,
    false,
  );
  // Requests the URL filters dropped: such a drop is the SDK's own call about an extension / widget script, never the application's
  // veto, so it must not silence an explicit `logException` of the same thrown object (see the detection sink).
  const droppedByUrlFilter = new WeakSet<object>();
  const countedThrown = new WeakSet<object>();
  /** The value an adapter's / the application's `logException` built a request from (the request does not carry it). */
  const loggedThrown = new WeakMap<ReportingRequest, unknown>();
  let extensionDrops = 0;
  const droppedForExtension = (request: ReportingRequest): boolean => {
    if (!dropsExtensionErrors || !isDetectedScriptReport(request)) return false;
    if (!isExtensionOnlyReport(request)) return false;
    // One INCIDENT is counted once: an adapter's report and a global detector can both meet the same thrown object.
    const thrown = thrownValueOf(request) ?? loggedThrown.get(request);
    if (identifiable(thrown)) {
      if (countedThrown.has(thrown)) return true;
      countedThrown.add(thrown);
    }
    extensionDrops += 1;
    let tens = extensionDrops;
    while (tens % 10 === 0) tens /= 10;
    if (tens === 1) {
      // Told AFTER the detector let go of the object (a microtask later): the host's `onError` may `logException` the very object
      // synchronously, and while the drop is still being decided the object's claim stands and would refuse it.
      const message = `Dropped ${extensionDrops} detected error(s) raised entirely by browser-extension scripts (ignoreExtensionErrors; set it to false to report them)`;
      void Promise.resolve().then(() => onErrorSafe(new Error(message)));
    }
    return true;
  };
  const urlFilterDrops = (request: ReportingRequest): boolean => {
    if (isUrlExempt(request)) return false;
    const dropped =
      ignoredByScriptUrl(request) || (!isUrlFiltered(request) && droppedForExtension(request));
    if (dropped) droppedByUrlFilter.add(request);
    return dropped;
  };
  const shouldIgnoreReport = (request: ReportingRequest): boolean => {
    droppedByUrlFilter.delete(request); // a decision of an earlier pass over a reused request is not this pass's
    // Every read of the (possibly hostile) request and every user callback is guarded: a filter that cannot
    // decide FAILS OPEN (the report is sent). `onErrorSafe`, not `onError`: a throwing host sink must not
    // turn a failed filter into a lost report.
    try {
      if (!isFilterableReport(request)) {
        return false; // a user-initiated report is never filtered
      }
    } catch (error) {
      onErrorSafe(error);
      return false; // a request that cannot even be classified is not filtered at all
    }
    try {
      if (ignoredByOption(request) || urlFilterDrops(request)) {
        return true;
      }
    } catch (error) {
      onErrorSafe(error);
    }
    try {
      const ignore = reportHook('ignore');
      if (ignore == null) {
        return false;
      }
      const verdict: unknown = ignore(request);
      if (isThenable(verdict)) {
        // An async filter cannot decide in time: send the report and swallow its rejection.
        Promise.resolve(verdict).catch(onErrorSafe);
        onErrorSafe(new Error('ReportHandler.ignore must be synchronous; the report was sent'));
        return false;
      }
      return verdict === true;
    } catch (error) {
      onErrorSafe(error);
      return false;
    }
  };

  /** The request's email as the filters see it, or undefined; a request that cannot be read (a revoked Proxy) has none. */
  const emailOf = (request: ReportingRequest): unknown => {
    try {
      return request.report.email;
    } catch {
      return undefined;
    }
  };
  /**
   * Mark `sent` as email-settled when these filters DECIDED its email (#335): the request arrived settled (an earlier pass), had an email
   * (the user identifier filled in, or the report's own, `''` included) when `before` was shown it, or carries one after `before` (it set
   * one). A forwarding client (Electron renderer) sends that on the wire so the receiving side does not fill in its own user identifier;
   * a request that had none and still has none (never set, or removed by `before` from a report that had none) is left to the receiver.
   * `before` removing an email the report HAD is a decision too, and is caught by the pre-`before` email.
   */
  const settleDecidedEmail = (probe: EmailProbe, sent: ReportingRequest): void => {
    if (probe.settled || probe.email != null || emailOf(sent) != null) settleEmail(sent);
  };
  /**
   * The report's email, made concrete BEFORE `before` runs (round 14): the report's own when it has one (an empty string suppresses),
   * else the user of the request it fired in, else the global user identifier (Android "email from global scope"). Assembly used to fill
   * it in AFTER the handlers, so deleting it in `before` (or a copy without it) still sent the user identifier. Now what `before` sees is
   * what is sent: delete, undefined or null sends none, leaving it alone keeps it. Guarded: a report that cannot take it is still sent.
   */
  const populateEmail = (request: ReportingRequest): void => {
    try {
      // Settled elsewhere (a renderer's filters, which may have REMOVED it): what arrived is what is sent.
      if (emailSettled(request)) return;
      const { report } = request;
      if (report.email != null) return;
      let user: string | undefined;
      try {
        // Guarded and type-checked (round 20): a user that throws or is not a string is no request user (the global identifier is
        // used), never one that suppresses it. Untold: the submit snapshot tells it, once.
        user = readContextString(contextProvider?.getCurrent(), 'user') || undefined; // an empty request user is no request user
      } catch {
        // a broken binding: the global identifier
      }
      const email = user ?? environment.getUserIdentifier();
      if (typeof email === 'string' && email !== '') report.email = email;
    } catch (error) {
      onErrorSafe(error);
    }
  };

  /**
   * The global attributes, then the request context's over them, merged into the report's own (which win) BEFORE the handlers run
   * (Android `IssueReportingRequest.initializeReport` copies the global attributes into the report first): `before` and `after` are shown
   * what is sent, and a key one removes is not sent. The request is marked (`settleAttributes`, with the keys shown) so assembly adds
   * neither layer again, and a forwarding client reads what was removed (`removedAttributes`). Done in place, so a handler holding
   * `report.attributes` edits the object the report sends. A forwarding client (an Electron renderer, a WebView) always merges, handler or
   * not. Guarded: a report that cannot take them (not an object, frozen, unreadable) is sent the old way (assembly adds the layers).
   * The layers are the LIVE ones, except for a crash upgrade of an error logged earlier (`upgradeBelow`): the ones of that report's submit.
   */
  // The attributes a crash upgrade's candidate merges: the logged report's own submit-time snapshots (global, then request context), not the
  // live ones of the crash (a crash detector usually runs outside the request, and the globals may have changed since the log).
  const upgradeBelow = new WeakMap<ReportingRequest, Record<string, AttributeValue>>();
  const populateAttributes = (request: ReportingRequest): void => {
    try {
      if (attributesSettled(request)) return;
      let own: Record<string, unknown>;
      let owned: Set<string>;
      try {
        const attributes: unknown = request.report.attributes;
        if (typeof attributes !== 'object' || attributes === null || ArrayIsArray(attributes))
          return;
        // A frozen or sealed object cannot take them: the old way (assembly adds the layers), silently.
        if (!ObjectIsExtensible(attributes)) return;
        own = attributes as Record<string, unknown>;
        owned = new Set(ObjectKeys(own)); // once: a rescan per global key was quadratic in the number of attributes
      } catch {
        return; // unreadable (a revoked Proxy): assembly tells it, once; the old way
      }
      let below = upgradeBelow.get(request);
      if (below === undefined) {
        let context: Record<string, AttributeValue> | undefined;
        try {
          context = snapshotRequestContext(contextProvider?.getCurrent(), () => {})?.attributes;
        } catch {
          // a broken binding: the global attributes alone
        }
        below = { ...environment.getAllAttributes(), ...context };
      }
      // The receiving side of a forwarded report leaves out the global attributes the sender's handler removed.
      const withheld = new Set(withheldAttributes(request));
      for (const key of ObjectKeys(below)) {
        if (owned.has(key) || withheld.has(key)) continue;
        // defined as an own property: a `__proto__` attribute stays a key, never a prototype
        ObjectDefineProperty(own, key, {
          value: ArrayIsArray(below[key]) ? [...(below[key] as string[])] : below[key], // a list is a COPY: an in-place edit stays the handler's
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      settleAttributes(request, ObjectKeys(own)); // what the handlers are shown
    } catch (error) {
      onErrorSafe(error);
    }
  };

  /**
   * Run `after` on `request` (Android `onAfterReportCreated`). It may edit the request; what it BREAKS that assembly cannot handle (a
   * deleted report or source, a source type that is not a string) is sent neutralized, like a broken `before` (round 14: such a report
   * was lost): a minimal report, a minimal crash (round 17: nothing of the original; round 18: one constant marker frame), the skeleton's source; never content put back. Told once. Every other
   * field of the wrong type is left out by assembly, told there. Returns what to send: `request` itself unless it was neutralized.
   */
  const runReportAfter = (
    request: ReportingRequest,
    after: ReportHandler['after'] | undefined,
  ): ReportingRequest => {
    const sent = runAfterHandler(request, after);
    // What is sent may be a NEW object (an async `after`, a field it broke, a frozen report copied): it carries the email decision of the
    // request it stands for (#335, else a forwarding renderer would let the receiver fill in the user a `before` removed). An email
    // `after` itself set needs no mark: a report that has one is never filled in.
    if (sent !== request && emailSettled(request)) settleEmail(sent);
    if (sent !== request) carryAttributeDecision(request, sent); // the forwarded copy carries the attribute decision over the wire
    return sent;
  };
  const runAfterHandler = (
    request: ReportingRequest,
    after: ReportHandler['after'] | undefined,
  ): ReportingRequest => {
    if (after === undefined) return request;
    const arrived = unassemblableProblems(request);
    const skeleton = requestSkeleton(request);
    let returned: unknown;
    try {
      returned = after(request);
    } catch (error) {
      onErrorSafe(error);
    }
    // An async `after` (review on #346) keeps editing the request after it returned: as for an async `before`, it is not awaited and what
    // is sent is DETACHED from the object it keeps editing, told once. A rejection is the handler's own error: told too, never unhandled.
    const thenable = isThenable(returned);
    if (thenable) Promise.resolve(returned).then(undefined, onErrorSafe);
    try {
      // Every list it left, read ONCE before any check (round 17), as for `before`: a copy of the snapshots when the report refuses the
      // write.
      const settled = settleLists(request, onErrorSafe) as ReportingRequest;
      const broken = unassemblableProblems(settled).find((problem) => !arrived.includes(problem));
      if (thenable) {
        onErrorSafe(
          new Error(
            `ReportHandler.after returned a promise: the report was sent without waiting for it, as the request stood when after returned${broken === undefined ? '' : `, what fails the check left out or emptied (${broken})`}`,
          ),
        );
        return neutralizeRequest(settled, skeleton, true);
      }
      if (broken === undefined) return settled;
      onErrorSafe(
        new Error(
          `ReportHandler.after left the request unsendable (${broken}): it was sent with what fails the check left out or emptied`,
        ),
      );
      return neutralizeRequest(settled, skeleton);
    } catch (error) {
      // What it left cannot even be judged (round 18: a revoked Proxy threw out of a check, and the report was lost untold): the
      // minimal report, built from the skeleton alone. Never content put back.
      onErrorSafe(error);
      return neutralizeRequest(undefined, skeleton);
    }
  };

  // Apply the report handler's `before` (mutate/veto) at report entry — before assembly. null = veto.
  // Before the handler runs, a crash/error report whose severity was only DERIVED takes the configured
  // `reportDefault{Crash,Error,Bug}Priority`; the handler (and any explicit severity) still wins.
  const applyReportBefore = (
    request: ReportingRequest,
    /**
     * Flood control, in two phases. It DECIDES after the ignore filters (an ignored report is never counted) and before `before` (which
     * sees the note it adds): `false` drops. It returns the COMMIT, run whenever the report is sent (a `before` that throws or returns
     * garbage included: it fails open), so only a report the application vetoes with null spends no budget and leaves its drop note owed to
     * the next detected report sent.
     */
    admit?: (request: ReportingRequest) => (() => void) | false,
    /**
     * `false` for a report whose email was already settled by an earlier pass of these filters (a crash upgrade of a pending error,
     * see upgradeToCrash): an email that `before` removed then must stay removed, never be filled in again.
     */
    prefillEmail = true,
  ): ReportingRequest | null => {
    // Whether THESE filters decided the email (#335): see `settleDecidedEmail`. Told apart from "never set" for a forwarding client.
    const probe: EmailProbe = { settled: emailSettled(request), email: undefined };
    const result = filterReport(request, admit, prefillEmail, probe);
    if (result !== null) settleDecidedEmail(probe, result);
    // The handlers were shown the attributes (`populateAttributes` marked `request`): what is returned stands for them, a copy included.
    if (result !== null) {
      carryAttributeDecision(request, result);
      carryIdempotencyKey(request, result); // and the key its producer named (#731)
    }
    return result;
  };
  const filterReport = (
    request: ReportingRequest,
    admit: ((request: ReportingRequest) => (() => void) | false) | undefined,
    prefillEmail: boolean,
    probe: EmailProbe,
  ): ReportingRequest | null => {
    const { report } = request;
    if (hasDefaultSeverity(report)) {
      if (report.type === 'crash') {
        report.severity = crashPriority;
      } else if (report.type === 'error') {
        report.severity = errorPriority;
      } else if (report.type === 'bug') {
        report.severity = bugPriority;
      }
    }
    if (prefillEmail) populateEmail(request);
    probe.email = emailOf(request); // what `before` is shown
    // The filters run next, on the report as `before` will see it (configured default severity applied) and
    // before anything is persisted or uploaded, so a dropped report costs nothing. Both FAIL OPEN.
    if (shouldIgnoreReport(request)) {
      return null;
    }
    const commit = admit === undefined ? undefined : admit(request);
    if (commit === false) {
      return null;
    }
    const before = reportHook('before');
    const hasHandler = before != null || reportHook('after') != null;
    // A forwarding client (an Electron renderer, a WebView) carries its own global attributes in the report even with no handler, so a
    // `setAttribute` there never silently vanishes. What its handlers REMOVED crosses the wire (`removedAttributes`) so the receiving side
    // does not add its own global attribute of that name back; the rest of the receiver's globals are added under the report's.
    if (hasHandler || options.triggerPipeline !== undefined) populateAttributes(request);
    if (before == null) {
      commit?.();
      return request;
    }
    // What the request ARRIVED with is never held against it: the SDK sends the request it built, or forwarded (Electron's main sends a
    // renderer's JSON as it is), without a `before`. Taken BEFORE `before` runs, which may edit the request in place, with the skeleton
    // (its structural strings, no user content) a field it breaks may be taken from.
    const arrived = requestProblems(request);
    const skeleton = requestSkeleton(request);
    let handled: unknown;
    let threw = false;
    try {
      handled = before(request);
    } catch (error) {
      threw = true;
      onErrorSafe(error);
    }
    if (threw) {
      // The throw itself is told above; this tells what was SENT (the documented partial of failing open): the request as its in-place
      // edits left it, scrubbed or not.
      onErrorSafe(
        new Error(
          'ReportHandler.before threw: the report was sent as the request stood when it threw',
        ),
      );
    }
    // Only an explicit null vetoes (the documented API); after a throw `handled` is undefined.
    if (handled === null) return null;
    try {
      return judgeBefore(request, handled, threw, arrived, skeleton, commit);
    } catch (error) {
      // What it produced cannot even be judged (round 18: a revoked Proxy threw out of a check, logException rejected): the minimal
      // report, built from the skeleton alone (never content put back), told once.
      onErrorSafe(error);
      commit?.();
      return inheritFloodNote(request, ownSubmission(neutralizeRequest(undefined, skeleton)));
    }
  };
  /** The rest of {@link applyReportBefore}: what `before` returned (`handled`), judged and settled into what is sent. May throw. */
  const judgeBefore = (
    request: ReportingRequest,
    returned: unknown,
    threw: boolean,
    arrived: readonly string[],
    skeleton: ReturnType<typeof requestSkeleton>,
    commit: (() => void) | undefined,
  ): ReportingRequest => {
    let handled = returned;
    let ownReport: unknown;
    try {
      ownReport = request.report;
    } catch {
      // unreadable: not the report the handler returned
    }
    const thenable = isThenable(handled);
    // A COPY of the request the handler returned (an object of its own); else what is sent is the request as its in-place edits left it.
    const copy =
      !threw &&
      !thenable &&
      isPlainRecord(handled) && // never throws (round 18: a revoked Proxy threw out of logException)
      (handled as unknown) !== request &&
      handled !== ownReport;
    // Every list the handler left is read ONCE, here, before any check (round 17): what is checked, marked and sent is that snapshot, never
    // the handler's list read again (a Proxy answered a check 1 and a walk 2^32-1). A list that cannot be kept (unreadable, too long) is
    // dropped, told once: only that field. Settled in place; a report that refuses the write (frozen) goes on as a copy of the snapshots.
    const own = copy ? request : (settleLists(request, onErrorSafe) as ReportingRequest);
    if (copy) handled = settleLists(handled, onErrorSafe);
    else if (handled === request) handled = own;
    // `before` FAILS OPEN (owner decision 2026-12-06; Android's BugseeIssueReportingCoordinator wraps each handler so a failing one never
    // loses the report): a crash or error report is rare and the application's only record of it. Typed `ReportingRequest | null`, but a
    // JavaScript `before` throws or returns anything. What is sent is built from what the handler PRODUCED, never from the request as it
    // was (round 13: restoring a broken field put back what a scrubber had removed): the COPY it returned when that is an object, else the
    // request as its in-place edits left it. A field that fails its check is left out or emptied (`neutralizeRequest`); only structural
    // strings (ids, type, severity, the source's type and mechanism) are taken from the skeleton. A thenable (an async `before`) is not
    // awaited: the request as it stands NOW is sent, DETACHED from the object the handler keeps editing, and its settling is ignored.
    // Told ONCE (a throw: the throw itself). The flood commit runs on every path that sends.
    let kept: ReportingRequest;
    const got = threw ? undefined : describeNonRequest(handled, arrived);
    if (!threw && got === undefined) {
      kept = handled as ReportingRequest;
    } else {
      const produced = copy ? handled : own;
      const broken = requestProblems(produced).find((problem) => !arrived.includes(problem));
      // A copy reaches here only with a problem it added (else it was kept above), so `broken` is set for every copy.
      kept =
        thenable || broken !== undefined ? neutralizeRequest(produced, skeleton, thenable) : own;
      const neutral =
        broken === undefined ? '' : `, what fails the check left out or emptied (${broken})`;
      if (thenable) {
        Promise.resolve(handled).catch(() => {}); // its settling, a rejection included, is ignored: never unhandled
        onErrorSafe(
          new Error(
            `ReportHandler.before returned a promise: the report was sent without waiting for it, as the request stood when before returned${neutral}`,
          ),
        );
      } else if (!threw) {
        const what = copy
          ? 'the copy it returned was sent, what fails the check left out or emptied'
          : `the request was sent as it stands${neutral}`;
        onErrorSafe(
          new Error(
            `ReportHandler.before must return the request (or a copy of it) or null, synchronously; it returned ${got}: ${what}`,
          ),
        );
      }
    }
    commit?.();
    // A `before` that returns a new object: it takes over the count of drops the note reports (what a forwarding client sends along).
    return kept === request ? kept : inheritFloodNote(request, ownSubmission(kept));
  };

  // Flood control of DETECTED reports (detected-report-limiter.ts): per signature and a long-window cap. NOT the storm limiter of
  // `logException`: a flood of detected errors must not silence the application's own reports, nor the reverse. OFF when EITHER the
  // resolved launch option (a host that set the canonical key) OR the raw value the platform forwards is `false`; the raw bag tunes it.
  const detectedLimits =
    launchOptions.get<unknown>(DETECTED_REPORT_LIMIT_OPTION_KEY, true) === false
      ? false
      : resolveDetectedReportLimit(options.detectedReportLimit, onErrorSafe);
  // The ceiling in front of the pre-flood-control work of detected `logException` reports (see there).
  const detectedCeiling = createRateLimiter(clock, {
    ...options.captureRateLimit,
    limit: (options.captureRateLimit?.limit ?? 100) * DETECTED_STORM_FACTOR,
  });
  const detectedLimiter = createDetectedReportLimiter(clock, detectedLimits, {
    onError: onErrorSafe,
  });
  const admitDetected = (request: ReportingRequest): DetectedReportAdmission | false => {
    const admission = detectedLimiter.admit(request);
    const { admitted, note } = admission;
    if (!admitted) return false;
    if (note !== undefined) {
      try {
        const { report } = request;
        descriptionsBeforeNote.set(request, report.description);
        report.description =
          report.description == null || report.description === '' // null is absent (requestProblems)
            ? note
            : `${report.description}\n${note}`;
      } catch (error) {
        onErrorSafe(error); // a report that cannot take the note (frozen) is still sent
      }
    }
    return admission;
  };
  /**
   * The flood-control gate of ONE detected report, for `applyReportBefore`: the admission it decided (`false`: dropped), and whether the
   * report queue would refuse it. A report flood control LIMITS is asked about the report queue in the same turn as the submit that
   * follows, so the answer holds: one it would refuse as an overflow is never committed (no budget spent, its note stays owed, no marker
   * written) and is counted as a drop. Every other report (exempt, or flood control off) keeps the path it always had: its recovery
   * marker is written first and the queue's overflow keeps it for the next launch.
   */
  const floodGate = (): {
    admit: (request: ReportingRequest) => (() => void) | false;
    admission: DetectedReportAdmission | false | undefined;
    refused: boolean;
  } => {
    const gate: {
      admit: (request: ReportingRequest) => (() => void) | false;
      admission: DetectedReportAdmission | false | undefined;
      refused: boolean;
    } = {
      admission: undefined,
      refused: false,
      admit: (r) => {
        const admission = admitDetected(r);
        gate.admission = admission;
        if (admission === false) return false;
        const { commit, exemption } = admission;
        return () => {
          if (
            detectedLimits !== false &&
            exemption === undefined &&
            triggerPipeline?.accepts?.() === false
          ) {
            gate.refused = true;
            return;
          }
          commit();
        };
      },
    };
    return gate;
  };

  // Submit a finalized (post-before-filter) report. When a capture-recovery marker hook is present,
  // persist a pending marker (with the incident-time attributes + user identifier) BEFORE assembly, then
  // retire it once the incident is genuinely accounted for. All marker I/O is guarded; it must never
  // block or throw the capture path.
  const reportMarkers =
    typeof __BUGSEE_INJECTED_WEBVIEW__ !== 'boolean' ? options.reportMarkers : undefined;
  // Replace an incident's recovery marker (same key) with the report as it is NOW: what `after` left (`sent`), or the crash an upgrade
  // made of a pending error. A rewrite that fails REMOVES the marker (round 14): the one written earlier holds what the handler may
  // have scrubbed since, and the next launch would upload it. The incident is then no longer recoverable after a crash, the lesser loss.
  const rewriteMarker = (
    request: ReportingRequest,
    identity: ReportIdentity = reportIdentity.get(request) ?? liveIdentity(),
    sent: ReportingRequest = request,
  ): void => {
    if (reportMarkers === undefined) {
      return;
    }
    const key = reportIdOf(request);
    const retire = (error: unknown): void => {
      onErrorSafe(error);
      try {
        reportMarkers.store.remove(key);
      } catch (removeError) {
        onErrorSafe(removeError);
      }
    };
    try {
      const rewritten = reportMarkers.store.put({
        generation: reportMarkers.generation,
        request: keyedBy(encodeRequestForMarker(limitAttachmentsForMarker(sent)), key),
        attributes: identity.attributes,
        userIdentifier: null, // the report carries its email (populated before `before`): never added back on recovery
      });
      if (isThenable(rewritten)) {
        Promise.resolve(rewritten).catch(retire);
      }
    } catch (error) {
      retire(error);
    }
  };
  /**
   * Flip a logged error report's `crash.json` to `handled: false` (it escaped: nobody recovered from it), and its recovery marker with it.
   * Not once assembly has read it. The app's `before` is NOT asked again: it saw the report as logged (the flag is not a new report), and
   * a veto of that report already stands for the object. Never throws: a report the app froze keeps `handled: true` and is told once.
   */
  const markUnhandled = (taken: ReportingRequest): void => {
    // Read quietly: what the app's `before` left unreadable (a string crash, a null report, a throwing trap) is told by assembly, once.
    let crash: CrashJson | undefined;
    try {
      const read = assemblyStarted.has(taken) ? undefined : taken.report.crash;
      // none (`before` removed it), native, or already unhandled: nothing to flip. A `crash` that is `null` or hostile THROWS here: quiet.
      if (read !== undefined && 'handled' in read && read.handled === true) crash = read;
    } catch {
      return;
    }
    if (crash === undefined) return;
    const flipped = { ...crash, handled: false };
    neverThrow(() => {
      taken.report.crash = flipped;
      rewriteMarker(taken);
    }, onErrorSafe);
  };
  // Two detections change what a logged report was (#659): a CRASH detector (below: Node's uncaughtException), and a page-alive
  // uncaught ERROR (the browser's window `error`), which only flips the logged report's `handled` flag (`markUnhandled`). The rest of
  // this note is about the crash. A crash detector met an object logException already reported: the error was NOT handled after all, it
  // escaped to the top (the app's `catch { logException(e); throw e }`). While that report is still unread by
  // assembly, make it the crash it turned out to be — trigger and mechanism from the detector, `handled: false`,
  // and the crash severity when the error one was only the default — so the incident keeps its crash semantics
  // AND stays one report. Returns whether the crash is accounted for. It is NOT when that report has already been
  // read (assembly began, or an injected pipeline serialized it at hand-off): then the caller files the
  // detector's crash as well — a crash is never lost to the dedup, even at the price of a second report.
  // Contained: a detector must never throw because an upgrade failed.
  // The crash passes the app's entry filters (ignore rules, then `before`) as the detector's own report would have,
  // but on a DETACHED candidate (copies of the pending report and its mutable parts), so a veto, or a handler that
  // scribbles on the candidate and then vetoes, leaves the pending error untouched. An accepted candidate (or the copy
  // `before` returned) is adopted onto the in-flight request, which is the one that ships: only the fields that
  // differ are written, and each completed write is reverted on its own if a later one is refused (a handler froze
  // part of the report), so the shipped report never says `crash` in one field and `error` in another.
  /** A report list as a new array from one bounded read; what is not a list as it is; one that cannot be kept, `undefined` (told later). */
  const listCopy = <T>(value: T): T => {
    const list = snapshotList(value, MAX_REPORT_LIST);
    return (list === NOT_A_LIST ? value : typeof list === 'string' ? undefined : list) as T;
  };
  const upgradeToCrash = (
    thrown: unknown,
    detected: ReportingRequest,
    pending?: ReportingRequest,
  ): boolean => {
    const taken = pending ?? (identifiable(thrown) ? takenReports.get(thrown) : undefined);
    if (taken === undefined) {
      return false; // claimed, but not by this client (another client, a relaunch): this detector files its report
    }
    if (taken instanceof Veto) {
      // Only an explicit null from `before` vetoes THAT report (round 15, owner rule): a report of a type it vetoed stays quiet
      // behind it; one of another type (the crash the vetoed error turned out to be) is filed through its own filters.
      // A flood-control drop is quiet for the crash detector, EXCEPT the report flood control exempts (the first one that ends the
      // process): that one is the report the exemption exists to keep, and it is filed through its own filters (review on #361).
      if (taken.flood && floodControlExemption(detected) === 'marked') return false;
      // A page-alive uncaught error (the browser's window `error`) is the same `error` type as the detected report flood control dropped, so
      // it would be judged by the same signature and dropped, and counted, a second time: it is quiet behind the drop (one incident, one drop).
      if (
        taken.flood &&
        detected.source.type === 'error' &&
        detected.source.mechanism === 'uncaught'
      )
        return true;
      return taken.vetoes(detected.report.type);
    }
    if (detected.source.type !== 'crash') {
      // Only a crash detector changes what the incident was, EXCEPT that a page-alive uncaught error (the browser's window `error`,
      // an error report with the `uncaught` mechanism) reaching an object the application already logged says nobody recovered from
      // it: the one report stays the error it is and becomes unhandled (#659).
      if (detected.source.mechanism === 'uncaught') markUnhandled(taken);
      return true;
    }
    const reverts: Array<() => void> = [];
    let deciding = false;
    // Whether the logged report was read whole (the crash candidate built). One that cannot be read (the app left a revoked Proxy, a
    // BigInt, a throwing trap in it) takes no upgrade: the crash is filed on its own, quietly HERE, because the logged report's own
    // assembly tells what in it cannot be read (round 18: one incident, told once).
    let read = false;
    try {
      const { report } = taken;
      if (!isPlainRecord(report)) {
        return false; // not a report any more (a BigInt, a list): nothing to upgrade, and its assembly tells
      }
      if (report.type === 'crash') {
        return true; // the one report already is the crash
      }
      if (assemblyStarted.has(taken)) {
        return false;
      }
      if (upgrading.has(taken)) {
        return true; // a detection nested in the crash filters below: the open decision is the one that counts
      }
      upgrading.add(taken);
      deciding = true;
      const fields = report as unknown as Record<string, unknown>;
      // Every own field, a non-enumerable one included: the serializer reads them by name, so a crash-time scrub must
      // see (and be able to drop) each of them.
      const own = ObjectFromEntries(
        ObjectGetOwnPropertyNames(fields).map((key) => [key, fields[key]]),
      ) as unknown as typeof report;
      const { crash, severity } = report;
      const candidate: ReportingRequest = {
        ...taken,
        source: { ...detected.source },
        report: {
          ...own,
          type: 'crash',
          // Each list copied from ONE bounded read (round 18: unbounded spreads of a list the kept request was given later hung the
          // detector sink); one that cannot be kept is left for the crash's `before` checks to tell. Not a list: as it is.
          labels: listCopy(report.labels),
          attributes: { ...report.attributes },
          signatures: listCopy(report.signatures),
          ...(report.attachments !== undefined
            ? { attachments: listCopy(report.attachments) }
            : {}),
          ...(report.userAttachments !== undefined
            ? { userAttachments: listCopy(report.userAttachments) }
            : {}),
          ...(crash !== undefined
            ? { crash: 'handled' in crash ? { ...crash, handled: false } : { ...crash } }
            : {}),
          severity:
            derivedAtSubmit.has(taken) && severity === errorPriority ? crashPriority : severity,
        },
      };
      read = true;
      upgradeBelow.set(candidate, {
        ...reportIdentity.get(taken)?.attributes,
        ...reportContexts.get(taken)?.attributes,
      });
      // A fresh object, so the default-severity stamp does not re-apply: the severity is settled above. Not asked of flood
      // control (the one report already spent its budget when an adapter's `detected` logException filed it; the application's own
      // logException is its data and needs none) and the email is not filled in
      // again (the error's `before` may have removed it). `before` fails open here as everywhere (round 13/14): what it breaks
      // is left out (neutralized), never restored from the pending error.
      // The incident was judged when it was logged (an explicit `logException` is never URL-filtered): its crash is not judged again.
      const accepted = applyReportBefore(exemptFromUrlFilters(candidate), undefined, false);
      if (accepted === null) {
        return true; // the app drops this crash: the error stays exactly as it was
      }
      const write = (target: Record<string, unknown>, key: string, value: unknown): void => {
        const had = ObjectHasOwn(target, key);
        const previous = target[key];
        target[key] = value;
        reverts.push(() => {
          if (had) {
            target[key] = previous;
          } else {
            delete target[key];
          }
        });
      };
      const remove = (target: Record<string, unknown>, key: string): void => {
        const previous = target[key];
        delete target[key]; // strict mode: a key the report refuses to drop throws here
        reverts.push(() => {
          target[key] = previous;
        });
      };
      const next = accepted.report as unknown as Record<string, unknown>;
      for (const key of ObjectGetOwnPropertyNames(fields)) {
        if (!ObjectHasOwn(next, key)) {
          remove(fields, key);
        }
      }
      for (const [key, value] of ObjectEntries(next)) {
        if (fields[key] !== value) {
          write(fields, key, value);
        }
      }
      write(taken as unknown as Record<string, unknown>, 'source', accepted.source);
      // The handler whose `before` accepted the crash is the one whose `after` runs at assembly (none, if it has none).
      reportAfter.set(taken, reportHook('after') ?? noAfter);
      // A handler installed AFTER the error was logged decided the crash's attributes (the global ones merged into the copy, what it deleted
      // gone): the report they now sit on adds neither layer again, from its submit-time snapshot either, and the marker says so.
      if (attributesSettled(accepted) && !attributesSettled(taken)) {
        carryAttributeDecision(accepted, taken);
        reportIdentity.set(taken, { attributes: {} });
        const context = reportContexts.get(taken);
        if (context !== undefined) reportContexts.set(taken, { ...context, attributes: {} });
      }
      rewriteMarker(taken);
      return true;
    } catch (error) {
      if (read) onErrorSafe(error); // a report that refuses the upgrade: leave it as it was, and file the crash as well
      for (const revert of reverts.reverse()) {
        neverThrow(revert, onErrorSafe);
      }
      return false;
    } finally {
      if (deciding) {
        upgrading.delete(taken);
      }
    }
  };
  // Claim a thrown object for the dedup window: true when it is already taken. Every claim this client makes ends in
  // `takeReport` (its report) or `takeVeto` (none), so an earlier occurrence's entry never outlives a new claim.
  // A FRESH claim (a new occurrence: no window, or an expired one) drops what an earlier occurrence left for the object, so a veto of
  // that occurrence never merges into this one's (round 16: it silenced the error logged for a later vetoed crash, unasked).
  //
  // Round 17: what an occurrence leaves is keyed by ITS claim. A `before` may outlive the window and, while it runs, see the object
  // taken again (a NEW claim). The earlier occurrence's report, veto or forget then lands nowhere: it holds the claim it was made under
  // (`claimOf`, read right after `claim`), and writes only while that is still the object's current one.
  // The claim is the dedup's own (round 18): a fresh claim ANOTHER client of the realm takes ends this client's stale one too.
  const claim = (thrown: unknown): boolean => {
    const taken = checkOrSetAlreadyCaught(thrown, clock.monotonicNow());
    if (!taken && identifiable(thrown)) takenReports.delete(thrown);
    return taken;
  };
  /** The claim `thrown` is held under now (undefined: not an object the dedup can key). */
  const claimOf = currentClaim;
  /** Whether `thrown` is an object still held under `held` (no newer claim took it since). */
  const heldBy = (thrown: unknown, held: object | undefined): thrown is object =>
    identifiable(thrown) && currentClaim(thrown) === held;
  // A claim that ended in NO report (flood control dropped it, the queue refused it, the submit threw): nothing stands for the object,
  // so a repeat detection within the window files its own report instead of reading an earlier occurrence's entry (or a veto), and the
  // claim itself is let go: the application's own logException of the object (not flood-controlled) files it (review on #346).
  const forget = (thrown: unknown, held: object | undefined): void => {
    // The incident flood control already DROPPED (an adapter's report, a veto with `flood` set) stays one incident: another detection of the same
    // object that is dropped too must not lift the veto and the claim, or its crash would be filed as a second report (review on #361).
    if (identifiable(thrown) && (takenReports.get(thrown) as Veto | undefined)?.flood === true)
      return;
    if (heldBy(thrown, held)) {
      takenReports.delete(thrown);
    }
    releaseClaim(thrown, held);
  };
  // `type`: the type of the report `before` dropped (what it was handed), added to what an earlier veto of the object holds.
  const takeVeto = (thrown: unknown, held: object | undefined, type: unknown): void => {
    if (heldBy(thrown, held)) {
      const prior = takenReports.get(thrown);
      takenReports.set(thrown, prior instanceof Veto ? prior.with(type) : new Veto(false, type));
    }
  };
  // The report now filed for a thrown object, so a crash detector meeting the object later can upgrade it (or, too
  // late for that, file its crash once). `derived`: its severity was the per-type default before the handler ran,
  // tracked per submitted request so a handler that returns a COPY keeps the default's provenance.
  const takeReport = (
    thrown: unknown,
    held: object | undefined,
    handled: ReportingRequest,
    derived: boolean,
  ): void => {
    if (!heldBy(thrown, held)) {
      return;
    }
    takenReports.set(thrown, handled);
    if (derived) {
      derivedAtSubmit.add(handled);
    }
  };
  const submitReport = (
    submitted: ReportingRequest,
    frozen?: Promise<ExportedCapture>,
  ): Promise<UploadResult> => {
    // ONE object submitted again (a provider firing it twice, a `before` returning a fixed object) is a second submission: it goes on
    // as a copy, so it has a key, a marker, a frozen capture and a settle of its own.
    const handled = submittedRequests.has(submitted)
      ? inheritFloodNote(submitted, resubmissionOf(submitted)) // nothing nested shared either (review on #346)
      : submitted;
    submittedRequests.add(handled);
    const key = reportIdOf(handled); // never submitted before: a fresh key
    if (frozen !== undefined) {
      frozenCaptures.set(handled, frozen);
    }
    // Capture the active request context NOW (submit is synchronous in the originating async context);
    // assembly runs detached/queued later, so it reads this snapshot from the WeakMap rather than a
    // by-then-stale active context. Absent contextProvider / no active context → nothing captured.
    // A custom provider whose getCurrent() throws degrades the same way — a broken binding must
    // never break reporting (the crash path is held to the same fail-safe as every other read of
    // the integrator-replaceable store; R-5).
    // Round 20: read ONCE into a plain snapshot, every field guarded: the context is the application's object, and a throwing accessor,
    // a revoked trace or a contextId that is not a string lost the report. Only such a field is left out; told once, in one error.
    let captured: RequestContextSnapshot | undefined;
    const contextProblems: string[] = [];
    try {
      captured = snapshotRequestContext(contextProvider?.getCurrent(), (text) =>
        contextProblems.push(text),
      );
    } catch {
      captured = undefined;
    }
    if (contextProblems.length > 0) onErrorSafe(new Error(contextProblems.join('; ')));
    // A request whose `report.attributes` already hold the global and context layers (`populateAttributes`) adds neither again.
    const settled = attributesSettled(handled);
    // A forwarded report's sender removed some global attributes (`withholdAttributes`): the receiver's of those names are not added.
    const withheld = withheldAttributes(handled);
    if (captured !== undefined) {
      reportContexts.set(
        handled,
        settled
          ? { ...captured, attributes: {} }
          : captured.attributes === undefined
            ? captured
            : { ...captured, attributes: without(captured.attributes, withheld) },
      );
    }
    // Snapshot the global identity NOW, for the same reason and in the same turn as the context above.
    // The marker and the bundle read this ONE snapshot, so a recovered report and a live upload of the
    // same incident can never disagree.
    const identity = settled
      ? { attributes: {} }
      : { attributes: without(liveIdentity().attributes, withheld) };
    reportIdentity.set(handled, identity);
    const submittedAfter = reportHook('after');
    if (submittedAfter !== undefined) {
      reportAfter.set(handled, submittedAfter);
    }
    // Did this incident's marker reach DURABLE storage? `true` when there was nothing async to wait for
    // (a synchronous store that did not throw). It decides nothing about retirement — it decides whether
    // keeping the marker actually preserves the incident, or only looks like it does.
    let markerDurable: boolean | Promise<boolean> = true;
    // Apply the attachment limits NOW, so the marker below persists at most 3 x 3 MB of valid data (not an
    // arbitrary pile of bytes) and assembly never meets a malformed one. Never lets the report be lost.
    let markerRequest: ReportingRequest | undefined = handled;
    try {
      normalizeReportAttachments(handled.report, onErrorSafe);
    } catch (error) {
      onErrorSafe(error);
      // The limits could not be applied in place (a handler froze the report): the marker still must not
      // persist what they would drop, so it encodes a limited COPY. Assembly applies them again.
      // A hostile report (throwing Proxy/getter) can throw here too: the encode below is guarded and the
      // report must never be lost to its own recovery marker.
      try {
        markerRequest = limitAttachmentsForMarker(handled);
      } catch (limitError) {
        onErrorSafe(limitError);
        // Fail CLOSED: the unlimited request must not reach the marker, so it persists no
        // user attachments at all. Assembly still limits and ships them on the live path.
        try {
          markerRequest = { ...handled, report: { ...handled.report, userAttachments: [] } };
        } catch (copyError) {
          // Not even a copy can be made: persist no marker rather than an unlimited one.
          onErrorSafe(copyError);
          markerRequest = undefined;
        }
      }
    }
    if (markerRequest === undefined) {
      markerDurable = false; // no marker is persisted at all: the "unrecoverable" warning must still fire
    }
    if (reportMarkers !== undefined && markerRequest !== undefined) {
      try {
        const written = reportMarkers.store.put({
          generation: reportMarkers.generation,
          request: keyedBy(encodeRequestForMarker(markerRequest), key),
          attributes: identity.attributes,
          userIdentifier: null, // the report carries its email (populateEmail): recovery never adds one back
        });
        markerDurable = isThenable(written)
          ? Promise.resolve(written).then(
              () => true,
              (error: unknown) => {
                onErrorSafe(error);
                return false;
              },
            )
          : true;
      } catch (error) {
        onErrorSafe(error); // a throwing onError must not stop the report reaching its pipeline
        markerDurable = false;
      }
    }
    const injectedPipeline = options.triggerPipeline;
    const forward = (pipeline: TriggerPipeline): Promise<UploadResult> => {
      // An injected pipeline (Electron renderer, WebView) never goes through `assembleReport`, which is where
      // `after` runs for the built one. The report exists and `before` has had its say: same moment. It may
      // also SERIALIZE the request right here, so from now on an upgrade could not reach what is sent.
      assemblyStarted.add(handled);
      // The handler captured at submit, as the built pipeline does: one swapped while the report was held does not apply to it.
      return pipeline.report(runReportAfter(handled, reportAfter.get(handled) ?? submittedAfter));
    };
    let sent: Promise<UploadResult> | undefined;
    if (injectedPipeline !== undefined) {
      // A logged report is held for `holdLoggedReport` here too (#336), so a detection of the same task can still upgrade it (a crash) or flip it unhandled (a page error).
      // Handed on SYNCHRONOUSLY when the hold ends or is released (a WebView's stop posts its `bye` right after releasing: nothing may
      // cross behind it, or into the next session of the same page).
      let resolveSent!: (result: UploadResult | Promise<UploadResult>) => void; // set by the executor below, synchronously
      const handedOn = new Promise<UploadResult>((resolve) => {
        resolveSent = resolve;
      });
      const held = holdOf(handled, () => {
        try {
          resolveSent(forward(injectedPipeline));
        } catch (error) {
          onErrorSafe(error); // a throwing pipeline fails this report only: logException still resolves, never rejects
          resolveSent({ ok: false });
        }
      });
      // Not held: a throwing hand-off propagates to the submit, as before.
      sent = held === undefined ? forward(injectedPipeline) : handedOn;
    }
    const result = track(
      sent ?? triggerPipeline?.report(handled) ?? Promise.resolve({ ok: false }),
    );
    // Once the pipeline settles: tell the lifecycle listener how the upload went. Guarded — observing a
    // report must never be able to break it. (The report handler's `after` is NOT here: it runs before
    // assembly, see `assembleReport`.)
    const onSettled = (settled: UploadResult | undefined): void => {
      // Settled without being read (the queue refused it): nothing will ship it, so it must not be upgraded.
      assemblyStarted.add(handled);
      try {
        if (settled !== undefined && assembledReports.has(handled)) {
          const data = { reportId: key, result: settled };
          if (settled.ok) {
            lifecycle.emit(LifecycleEvents.AfterReportUploaded, data);
          } else if (settled.permanent !== true && settled.retained === true) {
            // Not refused, and durably staged: the next launch will retry it.
            lifecycle.emit(LifecycleEvents.ReportUploadFailedWithFutureRetry, data);
          } else {
            lifecycle.emit(LifecycleEvents.ReportUploadFailed, data);
          }
        }
      } catch (error) {
        onErrorSafe(error);
      }
    };
    result.then(onSettled, () => onSettled(undefined));
    if (reportMarkers !== undefined) {
      // WHEN MAY THIS MARKER BE RETIRED?
      //
      // Retiring it is a DELETION, and the most consequential one the SDK performs on the live path: the
      // marker is the only trace of an incident whose bundle never reached durable storage, and it is
      // what holds that incident's capture generation against `recoverReports`'s sweep — so retiring it
      // early loses the report AND the recording of a crash that has already happened.
      //
      // It used to be `result.then(clear, clear)` — retire on ANY settlement, retryable failures and
      // rejections included — justified by "by which point the durable bundle queue owns delivery". The
      // durable queue does not always: it CATCHES a throwing `BundleStore.put` and attempts the upload
      // anyway (durable-upload-pipeline.ts, deliberately, so a full disk still gets the crash out), and
      // then nothing at all is staged. A read-only disk plus one 503 erased blob, marker and recording.
      //
      // So there are exactly two justifications. The first is the rule every other retirement site in the
      // SDK follows — `capture-recovery.ts:101,196` and `native-crash-recovery.ts:138` gate on
      // `isUploadSettled` ALONE and never read `retained`, which is the conservative half of this one:
      //
      //   • the upload SETTLED — delivered, or permanently refused. Nothing is left to carry forward.
      //   • the queue RETAINED the bundle — the bytes are durably staged under this incident's id, so the
      //     next launch replays them and reconciles this marker away. This is the case the old comment
      //     was describing; it is now checked instead of assumed.
      //
      // Anything else — a retryable failure with nothing staged, or a rejection, where NOTHING is known —
      // keeps the marker. That is not a leak: the next launch rebuilds the incident from it and retires it
      // on settle, which is precisely what capture recovery exists to do.
      const clear = (settled: UploadResult): void => {
        // The whole body is guarded, the predicate included. `settled` comes from an INJECTABLE pipeline
        // and so is not guaranteed to be an `UploadResult`; reading `.retained` off it outside the try
        // threw inside a `.then` whose only handler covers the upstream promise, which surfaced as an
        // unhandled rejection in the host application. Failing here also means nothing is known about
        // the upload, and the fail-safe answer to that is to KEEP the marker.
        try {
          if (!isUploadSettled(settled) && settled.retained !== true) {
            // Keeping the marker is the right answer — but it only preserves the incident if the marker
            // itself is durable. On the browser tier it shares a database with the bundle, so quota
            // exhaustion fails both together and the marker survives only in the store's in-memory
            // mirror, which dies with the page. Nothing can rescue the incident at that point; saying so
            // is the difference between a degraded install and an invisible one.
            void Promise.resolve(markerDurable).then((durable) => {
              if (!durable) {
                onErrorSafe(
                  new Error(
                    `Bugsee: incident ${key} is unrecoverable — the upload did not complete, ` +
                      'nothing was durably staged, and its report marker could not be persisted.',
                  ),
                );
              }
            });
            return;
          }
          reportMarkers.store.remove(key);
        } catch (error) {
          onError(error);
        }
      };
      result.then(clear, () => {});
    }
    return result;
  };

  // The provider/extension-facing surface passed to providers at start().
  const context: Client = {
    operations,
    captureAggregator,
    addCaptureProvider: captureCoordinator.addProvider,
    addDetectionProvider: detectionCoordinator.addProvider,
  };

  // `getLaunchOptions()` / `getHostLaunchOptions()` report the values the client actually applies, not the
  // raw host input: an unrecognised priority or log level reads as the fallback it was replaced by,
  // and the notify window as the whole-millisecond figure in force. Only keys the view already carries
  // are rewritten, so the host view still lists only what the host supplied.
  const inEffect = (
    view: Readonly<Record<string, unknown>> | undefined,
  ): Record<string, unknown> => {
    const out: Record<string, unknown> = { ...view };
    const applied: Record<string, unknown> = {
      [BugseeOption.CaptureLogsLevel]: logsLevel,
      [BugseeOption.ReportingDefaultCrashPriority]: crashPriority,
      [BugseeOption.ReportingDefaultErrorPriority]: errorPriority,
      [BugseeOption.NotifyFlushDelay]: notifyFlushDelayMs,
    };
    for (const [key, value] of ObjectEntries(applied)) {
      if (key in out) {
        out[key] = value;
      }
    }
    if (BugseeOption.ReportingDefaultBugPriority in out) {
      out[BugseeOption.ReportingDefaultBugPriority] =
        parseSeverityName(out[BugseeOption.ReportingDefaultBugPriority]) ?? 'high';
    }
    return out;
  };

  const client: InternalBugseeClient = {
    ...context,

    registerExt: extensionRegistry.registerExt,
    ext: extensionRegistry.ext,

    // Internal DI container facade (token-typed over the generic @bugsee/service container): a contract's
    // ServiceToken carries its instance type, so register/resolve are type-checked without a magic string.
    addService<T>(service: Service<T>): void {
      services.addService(service);
    },
    getService<T>(token: ServiceToken<T>): T {
      return services.getProvider(token).getImmediate();
    },
    getServiceProvider<T>(token: ServiceToken<T>): Provider<T> {
      return services.getProvider(token);
    },

    setUserIdentifier: environment.setUserIdentifier,
    getUserIdentifier: environment.getUserIdentifier,
    clearUserIdentifier: environment.clearUserIdentifier,

    // Checked when SET (round 18): a value an attribute cannot be (a cycle, a BigInt, a revoked Proxy) is refused and told, and a list is
    // kept as a copy. Spread raw into every later manifest, one such value broke every report after it. Never throws.
    setAttribute(key: string, value: AttributeValue): void {
      if (typeof key !== 'string') {
        onErrorSafe(new Error('setAttribute: ignoring an attribute whose key is not a string'));
        return;
      }
      // Round 21 (Android parity): a 50 MB value made every later manifest.json 50 MB. Refused, never cut.
      const settable = settableAttribute(value);
      if ('refused' in settable) {
        onErrorSafe(new Error(settable.refused));
        return;
      }
      environment.setAttribute(key, settable.kept);
    },
    getAttribute: environment.getAttribute,
    clearAttribute: environment.clearAttribute,
    clearAllAttributes: environment.clearAllAttributes,
    getAllAttributes: environment.getAllAttributes,

    // A filter is a function, or null / undefined to clear it; anything else is refused, told, the filter left as it was (round 19: a
    // non-function filter dropped every later log / breadcrumb / span / network event).
    setNetworkEventFilter(filter: NetworkEventFilter | null): void {
      if (acceptedFilter('setNetworkEventFilter', filter)) filters.network = filter ?? null;
    },
    setLogEventFilter(filter: LogEventFilter | null): void {
      if (acceptedFilter('setLogEventFilter', filter)) filters.log = filter ?? null;
    },
    setBreadcrumbFilter(filter: BreadcrumbFilter | null): void {
      if (acceptedFilter('setBreadcrumbFilter', filter)) filters.breadcrumb = filter ?? null;
    },
    setSpanFilter(filter: SpanFilter | null): void {
      if (acceptedFilter('setSpanFilter', filter)) filters.span = filter ?? null;
    },
    setReportHandler(handler: ReportHandler | null): void {
      // An object (or null / undefined to clear). Its hooks are read where they are used, guarded (`reportHook`).
      if (handler == null || typeof handler === 'object' || typeof handler === 'function') {
        filters.report = handler ?? null;
        return;
      }
      onErrorSafe(
        new Error(
          'setReportHandler: ignoring a handler that is not an object (the handler is left as it was)',
        ),
      );
    },
    setLifecycleEventsListener: lifecycle.set,
    emitLifecycleEvent: lifecycle.emit,
    deferBlackoutStarted(): void {
      blackoutStartedOwed = true;
    },
    noteDroppedUpstream(count: number, reason: string): void {
      detectedLimiter.droppedUpstream(count, reason);
    },
    onKill(listener: () => void): void {
      if (killed) {
        neverThrow(listener, onErrorSafe);
      } else {
        killListeners.push(listener);
      }
    },
    stopDrain(): Promise<boolean> {
      return stopDrain ?? Promise.resolve(true);
    },

    addBreadcrumb(breadcrumb: BreadcrumbInput): void {
      if (killed || !isEnabled(BugseeOption.CaptureBreadcrumbs)) {
        return;
      }
      // Read ONCE, guarded, into a plain copy (round 19: `null`, a revoked Proxy or a throwing getter threw into the host).
      const copy = plainCopy(breadcrumb);
      if (copy === undefined) {
        onErrorSafe(
          new Error('addBreadcrumb: ignoring a breadcrumb that is not a readable object'),
        );
        return;
      }
      const timestamp = timeOf(copy.timestamp) ?? clock.wallNow();
      const filtered = runFilter(
        filters.breadcrumb,
        { ...copy, timestamp } as BreadcrumbInput & { timestamp: number },
        onError,
      );
      if (filtered === null) {
        return; // dropped by the breadcrumb filter
      }
      // What the filter returned, checked like the input: a readable object with a time.
      const kept = plainCopy(filtered);
      const keptTime = kept === undefined ? undefined : timeOf(kept.timestamp);
      if (kept === undefined || keptTime === undefined) {
        onErrorSafe(new Error('breadcrumb filter returned what is not a breadcrumb: dropped'));
        return;
      }
      captureAggregator.addEntry(
        new CaptureDataEntryBase('breadcrumbs', keptTime, { ...kept, timestamp: keptTime }),
      );
    },

    log(message: string, level: LogLevel | LogLevelName = 'info', timestamp?: number): void {
      if (killed) {
        return;
      }
      // Every argument read ONCE and normalised (round 19: a Symbol or flipping message wrote an entry with NO message, and a revoked
      // Proxy or Symbol level threw into the host). What cannot be used is coerced, told once for the call.
      const problems: string[] = [];
      const name = parseLogLevelName(level);
      if (name === undefined) problems.push('the level is not a log level (logged at info)');
      if (!isLogLevelEnabled(name ?? 'info', logsLevel)) {
        tellProblems('log', problems);
        return;
      }
      const text = textOf(message);
      if (text === undefined) problems.push('the message cannot be turned into text (not logged)');
      const ts = timestamp === undefined ? undefined : timeOf(timestamp);
      if (timestamp !== undefined && ts === undefined) {
        problems.push('the timestamp is not a finite number (the current time is used)');
      }
      tellProblems('log', problems);
      if (text === undefined) return;
      const entry: LogEvent = {
        timestamp: ts ?? clock.wallNow(),
        // As the app passed it (a name or a wire number) when it is a level, so a `logFilter` sees what it was written against.
        level: name === undefined ? 'info' : typeof level === 'number' ? level : name,
        source: 'logger',
        message: text,
      };
      const filtered = runFilter(filters.log, entry, onError);
      if (filtered === null) {
        return; // dropped by the log filter
      }
      // The wire level is NUMERIC (mobile parity). Encoded AFTER the filter so a user's
      // `logFilter` still sees the friendly name it was written against — the same ordering the capture
      // provider uses. This path, the MANUAL API, was left unfixed and kept shipping the string.
      // What the filter returned is checked like the input (a message, a level, a time), or dropped.
      const wire = wireLogEntry(filtered);
      if (wire === undefined) {
        onErrorSafe(new Error('log filter returned what is not a log entry: dropped'));
        return;
      }
      captureAggregator.addEntry(new CaptureDataEntryBase('log', wire.timestamp, wire));
    },

    event(name: string, params?: Record<string, unknown>): void {
      if (killed) {
        return;
      }
      if (typeof name !== 'string') {
        onErrorSafe(new Error('event: ignoring an event whose name is not a string')); // round 19: the name is required
        return;
      }
      const timestamp = clock.wallNow();
      captureAggregator.addEntry(
        new CaptureDataEntryBase('events.user', timestamp, {
          timestamp,
          name,
          ...(params !== undefined ? { params } : {}),
        }),
      );
    },

    trace(name: string, value: unknown): void {
      if (killed) {
        return;
      }
      if (typeof name !== 'string') {
        onErrorSafe(new Error('trace: ignoring a trace whose name is not a string')); // round 19: the name is required
        return;
      }
      const timestamp = clock.wallNow();
      captureAggregator.addEntry(
        new CaptureDataEntryBase('traces.user', timestamp, { timestamp, name, value }),
      );
    },

    setRoute(route: string): void {
      if (killed) {
        return;
      }
      // Not wrapped, unlike `setView`: `sanitizeRoutePattern` takes `unknown` and never reads a property (a non-string is
      // `undefined`, a string cannot throw), and the tracker isolates a throwing subscriber itself.
      const clean = sanitizeRoutePattern(route);
      if (clean !== undefined) {
        screenTracker.setRoute(clean);
      }
    },

    setView(view: string | { name: string; type?: string } | null): void {
      if (killed) {
        return;
      }
      // Contained: `view` may be a hostile object (a throwing getter, a Proxy).
      neverThrow(() => {
        const clean = normalizeView(view);
        if (clean !== undefined) {
          screenTracker.setView(clean);
        }
      }, onErrorSafe);
    },

    logException: function logException(
      error: unknown,
      givenOptions?: InternalLogExceptionOptions,
    ): Promise<UploadResult> {
      // Each option read ONCE, guarded: a throwing getter or a revoked Proxy leaves that option out, told below (round 18).
      const { read, unreadable } = readOptions(givenOptions, EXCEPTION_OPTION_KEYS);
      const exceptionOptions = read as InternalLogExceptionOptions;
      // The context attached for THIS report is taken first, whatever happens next (stopped, deduped, rate-limited): it applies to
      // one report, and left on an instance the application reuses it would show on a later, unrelated one.
      const attachedContext = takeDisplayOnlyContext(error);
      const givenContext = exceptionOptions?.displayContext;
      const displayContext = isErrorLike(givenContext) ? givenContext : attachedContext;
      // After stop or in the kill-state, logException is a silent no-op.
      if (stopped || killed) {
        return Promise.resolve({ ok: false });
      }
      // An unhandled promise rejection is never a crash: its `handled` flag is the option's, its type stays `error`.
      const rejection = exceptionOptions?.mechanism === 'unhandledrejection';
      // Instance dedup: a re-capture of the same thrown object — by logException or by a detector (see the
      // detection sink in launch) — is a no-op. Unless all that stands for it is a VETO of another type (round 15: a vetoed crash
      // does not silence the error the app logs for it): only an explicit null from `before` vetoes THAT report.
      if (isAlreadyCaught(error, clock.monotonicNow())) {
        const prior = takenReports.get(error as object);
        if (!(prior instanceof Veto) || prior.vetoes('error')) {
          return Promise.resolve({ ok: false });
        }
      }
      // Storm self-protection: drop beyond the rolling capture rate. A dropped error is NOT recorded as
      // caught, so a detector that meets it next (a wrapper rethrew it) still reports it.
      // A report flood control limits (`detected`, of a mechanism it limits) is decided by flood control, not by the application's guard: a
      // flood of one adapter error neither uses up the application's allowance nor hides a different error (review on #361). Only a CEILING
      // of its own stands in front of the work done before flood control can decide (report site, crash build): DETECTED_STORM_FACTOR times
      // the application's guard, so a different error is hidden only by a storm of that size; what it drops is counted and noted. With flood
      // control off, or a mechanism it does not limit, the report keeps the application's guard.
      const floodControlled =
        exceptionOptions?.detected === true &&
        detectedLimits !== false &&
        (FLOOD_CONTROLLED_MECHANISMS as readonly unknown[]).includes(
          exceptionOptions.mechanism ?? 'programmatic',
        );
      if (floodControlled) {
        if (!detectedCeiling.tryAcquire()) {
          detectedLimiter.droppedUpstream(
            1,
            'dropping detected reports beyond the capture-storm ceiling',
          );
          return Promise.resolve({ ok: false });
        }
      } else if (!rateLimiter.tryAcquire()) {
        return Promise.resolve({ ok: false });
      }
      // Marked from here on, so nothing below may throw out of logException: the rethrow's detector would
      // skip this object, and the incident would have no report at all. Hence `onErrorSafe` throughout.
      const claimedBefore = claim(error); // a claim already standing (a report, an application veto) is not this occurrence's to erase
      const held = claimOf(error); // what this occurrence writes, it writes under ITS claim
      const told = unreadableOptions(
        'logException',
        unreadable,
        EXCEPTION_OPTION_KEYS.slice(0, PUBLIC_EXCEPTION_OPTIONS),
      );
      if (told !== undefined) onErrorSafe(told);
      // The call site is made HERE, in logException's own frame (see `site` below), never inside `fileClaimed`, whose frame the
      // fallback's SDK frame count does not include.
      const site = new Error();
      // Still, a seam may throw (an injected stack parser): the occurrence then ends in no report, so the claim is let go, and the
      // rethrow's detector (or the next call) files the object's report after all (round 18).
      try {
        return fileClaimed();
      } catch (failure) {
        onErrorSafe(failure);
        forget(error, held);
        return Promise.resolve({ ok: false });
      }
      function fileClaimed(): Promise<UploadResult> {
        // The caller's catch block is still on the stack RIGHT HERE and nowhere after here. Isolated: a
        // platform failing to read the live scope must never cost the report it was decorating.
        try {
          options.onReportSite?.(error);
        } catch (reportSiteError) {
          onErrorSafe(reportSiteError);
        }
        const message = isErrorLike(error) ? errorSummary(error) : describeThrown(error);
        // Structured crash.json: built from the Error's stack + per-frame debug-ids. handled: true —
        // logException is a programmatically-logged (caught) exception. A non-Error gets a synthetic exception.
        // A thrown non-Error has no stack of its own, and shipping `frames: []` cost grouping, not just a
        // location (see callSiteFrames). The Error is constructed HERE, inside the public boundary, which
        // is what both capture strategies depend on; `logException` is a named function expression purely
        // so it can name itself as that boundary.
        // An Error is given them too, LAZILY: they are taken only when it has no frames of its own (a stripped stack, round 16 U1). Its
        // `site` is still made in the boundary (above), where the fallback (no `captureStackTrace`) counts the SDK frames from.
        const takeCallSite = (): StackFrame[] =>
          exceptionOptions?.callSiteStack !== undefined
            ? parseSupplied(exceptionOptions.callSiteStack, options.stackParser ?? parseV8Stack)
            : callSiteFrames(
                site,
                exceptionOptions?.callSite?.boundary ?? logException,
                options.stackParser ?? parseV8Stack,
                exceptionOptions?.callSite?.sdkFrames,
              );
        const syntheticFrames = isErrorLike(error) ? takeCallSite : takeCallSite();
        const crash = buildCrashJson(error, {
          parseStack: options.stackParser,
          handled: rejection ? rejectionsAsHandled : exceptionOptions?.unhandled !== true,
          ...(options.enrichFrames !== undefined ? { enrichFrames: options.enrichFrames } : {}),
          ...(syntheticFrames !== undefined ? { syntheticFrames } : {}),
          ...(exceptionOptions?.callSiteStack !== undefined ? { markerLeads: true } : {}),
          displayContext: displayContext ?? null,
        });
        // An Error with no frames of its own (an async platform rejection) may have been given a call site by an enricher (async-origin
        // capture): those frames ARE its trace, and the description reads like one. Stack + that + the `cause` chain (LinkedErrors).
        const callSite =
          crash?.exception.frames
            .filter((frame) => frame.origin === 'call')
            .map((frame) => `    ${frame.trace}`) ?? [];
        let description = describeError(error, callSite, displayContext);
        const extra = exceptionOptions?.extraDescription;
        if (typeof extra === 'string' && extra !== '') {
          description = description === undefined ? extra : `${description}\n${extra}`;
        }
        // What the call was made ON (the media element, its source and error code): the root cause, which the call site is not.
        if (options.describeTarget !== undefined) {
          try {
            const target = options.describeTarget(error);
            if (target !== undefined && target !== '') {
              description = description === undefined ? target : `${description}\n${target}`;
            }
          } catch (targetError) {
            onErrorSafe(targetError); // a failing sink must not stop the report either
          }
        }
        const crashOptions: { domain?: string; skipFrames?: number } = {};
        const domain = exceptionOptions?.domain;
        if (domain !== undefined) {
          if (typeof domain === 'string' && domain !== '') {
            crashOptions.domain = capDomain(domain, onErrorSafe);
          } else {
            onErrorSafe(
              new Error('logException: ignoring invalid `domain` (expected a non-empty string)'),
            );
          }
        }
        const skipFrames = exceptionOptions?.skipFrames;
        if (skipFrames !== undefined) {
          if (NumberIsInteger(skipFrames) && skipFrames >= 0) {
            crashOptions.skipFrames = skipFrames;
          } else {
            onErrorSafe(
              new Error(
                'logException: ignoring invalid `skipFrames` (expected a non-negative integer)',
              ),
            );
          }
        }
        applyExceptionOptions(crash, crashOptions, onErrorSafe);
        const request = createReportingRequest(
          {
            source: { type: 'error', mechanism: exceptionOptions?.mechanism ?? 'programmatic' },
            summary: message,
            ...(description !== undefined ? { description } : {}),
            ...(crash !== undefined ? { crash } : {}),
            ...(exceptionOptions?.severity !== undefined
              ? { severity: exceptionOptions.severity }
              : {}),
            ...(exceptionOptions?.labels !== undefined ? { labels: exceptionOptions.labels } : {}),
          },
          undefined,
          onErrorSafe,
        );
        const derived = hasDefaultSeverity(request.report);
        // A DETECTED error (a framework hook, a server adapter) is flood-controlled like a window `error`; the application's own call is
        // its data and is not (see `InternalLogExceptionOptions.detected`).
        const flood = exceptionOptions?.detected === true ? floodGate() : undefined;
        loggedThrown.set(request, error); // the filters count one incident once (a global detector may meet the same object)
        const handled = applyReportBefore(request, flood?.admit);
        if (
          flood !== undefined &&
          (flood.refused || (handled === null && flood.admission === false))
        ) {
          // Not sent, and counted (a drop, or a report the full queue refuses). The one thrown object is ONE incident: the crash detector
          // that meets it next (the window `error` of a rethrow: a crash on Node, an unhandled error in a page) must not file it as a
          // second report, so it stays quiet behind the drop (see `upgradeToCrash`). Only that: the application's own logException of the object is its data and files it (review on #346), and a
          // rejection of it is a detected `error` of the same signature, which flood control drops again.
          if (flood.refused) detectedLimiter.refused(request);
          if (heldBy(error, held)) {
            // merged into a veto the application's `before` left, never replacing it (review on #361)
            const prior = takenReports.get(error);
            takenReports.set(
              error,
              prior instanceof Veto ? prior.with('crash', true) : new Veto(true, 'crash'),
            );
          }
          return Promise.resolve({ ok: false });
        }
        if (handled === null) {
          // The SDK's own URL filter dropped a DETECTED report an adapter filed (React boundary, zone rejection, edge capture): no veto
          // of the application's stands behind the object, so its own `logException` of it is still asked and sent.
          if (droppedByUrlFilter.has(request)) {
            if (!claimedBefore) forget(error, held);
          } else takeVeto(error, held, request.report.type); // a report of this type meeting the object stays quiet behind the veto
          return Promise.resolve({ ok: false }); // vetoed by the report handler
        }
        // A crash detector meeting this object may still upgrade the report in flight. `handled` is never a request submitted before
        // (applyReportBefore hands a re-returned one on as its own copy, `ownSubmission`), so it IS the one in flight.
        takeReport(error, held, handled, derived);
        if (identifiable(error)) heldReports.set(handled, releases); // a detection of the same task may still upgrade it (a crash) or flip it unhandled (a page error)
        try {
          return submitReport(handled);
        } catch (failure) {
          // Never reached the pipeline: the drops its note reported are owed again (the budgets stay spent).
          if (flood?.admission) flood.admission.release();
          throw failure;
        }
      }
    },

    upload(uploadOptions?: InternalUploadOptions): Promise<UploadResult> {
      if (stopped || killed) {
        return Promise.resolve({ ok: false });
      }
      return sendUpload(uploadOptions);
    },

    notify(
      title: string,
      body?: string,
      severity?: SeverityName,
      fields?: Record<string, string>,
      urgent?: boolean,
    ): void {
      // `killed` implies `!launched` (the kill-state halts the client and a killed client never re-launches).
      if (!launched) {
        return;
      }
      try {
        notifyRelay?.enqueue({
          title,
          ...(body !== undefined ? { body } : {}),
          ...(severity !== undefined ? { severity } : {}),
          ...(fields !== undefined ? { fields } : {}),
          ...(urgent !== undefined ? { urgent } : {}),
        });
      } catch (error) {
        onError(error); // notify() must never throw into the host (hostile `fields`, ...)
      }
    },

    prepareUpload(): InternalPreparedUpload | null {
      if (stopped || killed) {
        return null;
      }
      // Freeze the capture now. The tenant scope is the one the eventual report will carry: the active
      // request context at THIS call (a dialog is opened from the context it was asked for in).
      let owner: string | undefined;
      try {
        owner = readContextString(contextProvider?.getCurrent(), 'owner'); // guarded, a string or none (round 20)
      } catch {
        owner = undefined;
      }
      const frozen = freezeCapture(owner);
      // A rejected freeze is handled at assembly (live-drain fallback); this keeps it from being reported
      // as unhandled in the meantime.
      frozen.catch(() => undefined);
      let spent = false;
      return {
        send(sendOptions: InternalUploadOptions = {}): Promise<UploadResult> {
          if (spent || stopped || killed) {
            return Promise.resolve({ ok: false });
          }
          spent = true;
          return sendUpload(sendOptions, frozen);
        },
        discard(): void {
          spent = true;
        },
      };
    },

    isLaunched(): boolean {
      return launched;
    },

    // Refused while the client is not launched, as on Android: there is nothing to black out, and the
    // BlackoutStarted/Ended events would describe a state that changed nothing.
    startBlackout(): void {
      if (!ownsBlackout()) {
        // A stale handle: the blackout belongs to the current client, so the request goes THERE (fail closed:
        // an app asking for privacy gets it). Nobody launched to take it: say so rather than ignore it.
        const current = getCarrierBlackoutOwner(processCarrier);
        if (current?.isLaunched() === true) {
          current.start();
        } else {
          onErrorSafe(
            new Error(
              'Bugsee: startBlackout() on a stale client handle, and no client is launched; ignored',
            ),
          );
        }
        return;
      }
      if (launched) {
        blackout.start();
      }
    },

    // Allowed while stopped, unlike start: an app that stopped during a blackout must be able to lift
    // it, or the carried process flag would make the NEXT launch start dark with no event to say so.
    endBlackout(): void {
      if (!ownsBlackout()) {
        // Never lifted from a stale handle: that would clear the process flag under the live client.
        onErrorSafe(
          new Error(
            'Bugsee: endBlackout() on a stale client handle ignored; end the blackout through the current client',
          ),
        );
        return;
      }
      blackout.end();
    },

    isBlackout(): boolean {
      // A stale handle answers with the PROCESS flag: its own state is a stopped client's memory.
      return !ownsBlackout() && processCarrier !== undefined
        ? getCarrierBlackout(processCarrier)
        : blackout.isActive();
    },

    getStatus(): BugseeStatus {
      if (stopping) {
        return BugseeStatus.Stopping;
      }
      if (!launched) {
        return BugseeStatus.Stopped;
      }
      return launching ? BugseeStatus.Launching : BugseeStatus.Launched;
    },

    getLaunchOptions(): Record<string, unknown> {
      return inEffect(options.launchOptionsView?.effective);
    },

    getHostLaunchOptions(): Record<string, unknown> {
      return inEffect(options.launchOptionsView?.host);
    },

    launch(): void {
      // A killed client (collector KILL_SDK) is permanently dead: re-launching must not re-arm it.
      if (killed || launched) {
        return;
      }
      if (options.restartable === false && (stopped || stopping)) {
        onError(
          new Error(
            'Bugsee: launch() was called on a client that has been stopped; build a new one with the platform launch(appToken) or relaunch()',
          ),
        );
        return;
      }
      if (stopping) {
        // A launch while the previous stop() is still draining ends that stop: from here on the client is
        // running, so the stale drain must not report Stopped (or suspend anything) when it finishes.
        stopping = false;
        lifecycle.emit(LifecycleEvents.Stopped);
      }
      // State first, events second: by the time a listener hears Launching the client already reads as
      // launching, so a listener that calls launch() again is a no-op and one that calls stop() aborts this
      // launch cleanly instead of racing it.
      generation += 1;
      const mine = generation;
      launched = true;
      launching = true;
      stopped = false;
      if (processCarrier !== undefined) {
        claimCarrierBlackoutOwner(blackoutOwner, processCarrier);
      }
      lifecycle.emit(LifecycleEvents.Launching);
      if (mine !== generation) {
        return; // a listener stopped the client before it started
      }
      stopDrain = undefined; // this launch starts a fresh life: a repeat stop() answers for ITS drain
      notifyRelay?.resume(); // a stop() suspended it; what was kept goes out now
      try {
        uploadPipeline?.resume?.(); // a stop() that gave up suspended its retries
      } catch (error) {
        onErrorSafe(error); // launch() must never throw, an injected pipeline included
      }
      adoptNotifyBacklog();
      if (mine !== generation) {
        return; // the onError of a failing resume() stopped the client: start nothing on it
      }
      // launch() must never throw: a throwing provider.start is isolated per coordinator
      // (a failed capture start must not prevent detection from starting) and routed to onError.
      try {
        captureCoordinator.start(launchOptions, isEnabled);
      } catch (error) {
        /* v8 ignore next 2 -- belt and braces: the coordinator isolates provider and gate failures */
        onError(error);
      }
      if (mine !== generation) {
        return; // a reporter stopped the client while the capture providers started
      }
      try {
        detectionCoordinator.start(context, isEnabled, (incoming) => {
          // The crash a surviving error turned out to be (the process died after the host's own handler ran): upgrade the report the
          // detector filed if assembly has not read it, and otherwise leave it as it is. Never a report of its own, never a dedup claim.
          const upgraded = upgradeTargetOf(incoming);
          if (upgraded !== undefined) {
            const filed = filedFor.get(upgraded);
            if (filed !== undefined) upgradeToCrash(undefined, incoming, filed);
            return true;
          }
          // One thrown object is one report (PR #324): a wrapper that captured it with logException and rethrew it (withBugseeEvent),
          // or the app's `catch { logException(e); throw e }`, hands the SAME object to a global detector, whose report would be a
          // second issue. Read off the ORIGINAL request (a resubmission copy does not carry it), before a handler can replace it. A
          // dedup hit is FINAL for the detector and spends no flood budget: the report it stands for already went through the filters
          // (a crash upgrade runs them again on the crash, see upgradeToCrash, without asking flood control a second time).
          const thrown = thrownValueOf(incoming);
          const taken = claim(thrown);
          const held = claimOf(thrown); // what this occurrence writes, it writes under ITS claim
          if (taken && upgradeToCrash(thrown, incoming)) {
            // The report this occurrence stands for is the one already filed for the object (a logged-then-rethrown error): a later
            // upgrade-only request of the detector reaches it, as it would a report this occurrence filed itself.
            const standing = identifiable(thrown) ? takenReports.get(thrown) : undefined;
            if (standing !== undefined && !(standing instanceof Veto))
              filedFor.set(incoming, standing);
            return true;
          }
          const request = ownSubmission(incoming); // admitted below: what it writes is this submission's alone
          // Not the rejection that ENDS the process (marked fatal: Node keeps its crash semantics), and not one a renderer already
          // judged under its own option (Electron: main's setting must not override the renderer's).
          if (
            rejectionsAsHandled &&
            request.source.mechanism === 'unhandledrejection' &&
            floodControlExemption(request) !== 'marked' &&
            !isUrlFiltered(request)
          ) {
            const { crash } = request.report;
            if (crash !== undefined && !crash.ndkCrash) {
              request.report.crash = { ...crash, handled: true };
            }
          }
          const derived = hasDefaultSeverity(request.report);
          const flood = floodGate();
          const handled = applyReportBefore(request, flood.admit);
          if (flood.refused) {
            detectedLimiter.refused(request);
            forget(thrown, held); // no report stands for the object: a repeat detection files (and asks flood control) again
            return false;
          }
          // `false` tells the detector flood control dropped it (it may report that failure again); a filtered report is final, and
          // the note it CARRIED in from another client is owed here again.
          if (handled === null) {
            if (flood.admission === false) {
              forget(thrown, held);
              return false;
            }
            detectedLimiter.notSent(request);
            if (droppedByUrlFilter.has(request)) {
              // The SDK's URL filter dropped it, not the application: no veto stands behind the object, so the application's own
              // `logException(event.reason)` of it is still asked and sent. A repeat detection is judged (and dropped) again.
              // Only a claim THIS occurrence made: one already standing (a report sent, an application veto) is not this drop's to erase.
              if (!taken) forget(thrown, held);
            } else {
              takeVeto(thrown, held, request.report.type); // a report of this type meeting the object stays quiet behind the veto
            }
            return true;
          }
          try {
            // A rejection report may still be upgraded by a later crash of the same object; a crash filed because the upgrade came
            // too late now is the one report, so a repeat detection stays quiet. `handled` is this submission's own (ownSubmission).
            takeReport(thrown, held, handled, derived);
            filedFor.set(incoming, handled);
            if (derived) derivedAtSubmit.add(handled);
            void submitReport(handled);
          } catch (error) {
            // Never reached the pipeline: the drops its note reported are owed again. A report that got here was admitted.
            (flood.admission as DetectedReportAdmission).release();
            forget(thrown, held);
            throw error;
          }
          return true;
        });
      } catch (error) {
        /* v8 ignore next 2 -- belt and braces: the coordinator isolates provider and gate failures */
        onError(error);
      }
      if (mine !== generation) {
        return; // a reporter stopped the client while the detection providers started
      }
      // Drive part rotation + out-of-window cleanup while launched (Android PartManager tick). Guarded: a
      // capture tick must NEVER throw out of the timer (it would surface as an uncaughtException and could
      // take down the host) — route any failure to onError instead.
      const runTick = (): void => {
        try {
          captureStore.tick(clock.wallNow());
        } catch (error) {
          onError(error);
        }
      };
      // A background-capable scheduler (the browser's) takes the tick off the timer task: part rotation + eviction wait for a quiet
      // moment instead of landing in the middle of an interaction. One is queued at a time (a starved queue must not pile them
      // up), and one that outlives this launch is dropped (the store is no longer ours to tick).
      let tickQueued = false;
      if (captureStore.needsTick !== false) {
        tickTimer = scheduler.setInterval(() => {
          // A scheduler that could not cancel this interval at stop() still fires it: the store is no longer ours to tick.
          if (mine !== generation) {
            return;
          }
          if (scheduler.postBackground === undefined) {
            runTick();
          } else if (!tickQueued) {
            tickQueued = true;
            try {
              scheduler.postBackground(() => {
                tickQueued = false;
                if (mine === generation) {
                  runTick();
                }
              });
            } catch (error) {
              // A custom scheduler that cannot defer: tell the host, run the tick here (it must never throw out of the timer, nor stop).
              tickQueued = false;
              onError(error);
              runTick();
            }
          }
        }, tickIntervalMs);
      }
      launching = false;
      lifecycle.emit(LifecycleEvents.Launched);
      if (blackoutStartedOwed) {
        blackoutStartedOwed = false;
        if (launched && blackout.isActive()) {
          lifecycle.emit(LifecycleEvents.BlackoutStarted);
        }
      }
    },

    stop(givenTimeout?: number): Promise<boolean> {
      const timeout = timeoutOf('stop', givenTimeout);
      if (!launched) {
        // Already stopped, or stopping: answer for the drain of THAT stop, within this call's own bound.
        // Never started, or killed (no drain was started): there is nothing left to wait for.
        if (stopDrain === undefined) {
          return Promise.resolve(true);
        }
        const repeat = boundDrain(stopDrain, timeout);
        // relaunch() can meet a client that is already stopping: its stop hands over here too, and does not suspend.
        return processCarrier !== undefined && getCarrierRelaunching(processCarrier)
          ? repeat
          : repeat.then(suspendUploadsIfGivenUp(generation));
      }
      // Is this the stop relaunch() issues? Decided NOW: by the time the drain settles the new client may be up.
      const handsOver = processCarrier !== undefined && getCarrierRelaunching(processCarrier);
      if (handsOver) {
        handoverEpoch = getCarrierRelaunchEpoch(processCarrier);
      }
      generation += 1;
      const mine = generation;
      launched = false;
      launching = false;
      stopped = true;
      const haltFailures = haltCapture(); // also valid mid-launch: a stop from the Launching listener has nothing started yet
      stopping = true;
      lifecycle.emit(LifecycleEvents.Stopping);
      // The shared drain is UNBOUNDED: it is the one real drain every stop() answers for, so a first
      // caller's deadline must not cap it (a repeat stop() could then never report true). Each caller applies
      // its own timeout only when racing it.
      const realDrain = startDrain();
      stopDrain = realDrain;
      // Reported last: a host onError that relaunches now meets a fully stopped client, and ends this stop the documented way.
      for (const failure of haltFailures) onErrorSafe(failure);
      // The stop relaunch() issues does NOT suspend: the process stays up, and nothing else would retry the old
      // client's uploads while it lives (its instance data belongs to a live pid that is not marked cleanly
      // stopped, so the new client's recovery leaves it alone). Its retries run on within their budget, as they
      // did before the suspend existed. A later explicit stop() of that client (the repeat path) still suspends.
      const settled = boundDrain(realDrain, timeout);
      return (handsOver ? settled : settled.then(suspendUploadsIfGivenUp(mine)))
        .finally(() => {
          // Only the LATEST transition owns these: a launch() that superseded this stop has already cleared
          // `stopping`, and its notify relay must keep running.
          if (mine === generation) {
            stopping = false;
            // A notification still waiting (offline) keeps its place for a re-launch but stops retrying: a
            // stopped SDK must not keep a timer, and so a request, alive.
            notifyRelay?.suspend();
            if (handsOver) {
              stashNotifyBacklog();
            }
          }
        })
        .then((drained) => {
          // After `stopping` clears, so a listener that reads getStatus() sees Stopped, not Stopping.
          if (mine === generation) {
            lifecycle.emit(LifecycleEvents.Stopped);
          }
          return drained;
        });
    },

    flush(timeout?: number): Promise<boolean> {
      return drainPending(timeoutOf('flush', timeout));
    },
  };
  return exposePublicSurface(client, whileAwaited);
}
