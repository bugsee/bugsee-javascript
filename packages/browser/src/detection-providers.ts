import type { WorkerSessionObserver } from '@bugsee/browser-utils';
import type { AsyncOriginReporting, NetworkSource } from '@bugsee/capture';
import type { BreadcrumbInput, CrashJson, DetectionProvider, StackFrame } from '@bugsee/core';
import {
  applyDebugIds,
  buildCrashJson,
  DetectionProviderBase,
  describeThrown,
  errorSummary,
  formatStack,
  isErrorLike,
  neverThrow,
  parseLocation,
  rejectedAtDescription,
  rejectionLabel,
  rejectionOf,
  stackOf,
  withSuppressed,
} from '@bugsee/core';
import { BugseeOption } from '@bugsee/protocol';
import { createFailureTracker, describeOpaqueScriptError } from './cross-origin-attribution';
import { type EarlyErrorBuffer, hasZoneJs } from './early-errors';
import { createLateRejectionRegistry, type LateRejectionRegistry } from './late-rejection-registry';
import { describeUnlocatedRejection, type RejectionContextEnv } from './rejection-context';
import { parseStack } from './stack';
import {
  createBrowserFrameEnricher,
  describeStacklessContext,
  stacklessFrames,
} from './stackless-error-context';

// Browser crash/error detection providers (globalErrorInterceptor on the browser,
// mechanisms). Each subscribes to a window event and submits a ReportingRequest via
// DetectionProviderBase: `error` → crash (mechanism 'uncaught'), `unhandledrejection` → error
// (mechanism 'unhandledrejection'). They DETECT + submit only; flush policy lives in launch(). The
// window event target is injectable for tests. Unlike node there is no process.exit window — the
// browser flushes via the pipeline / pagehide.

/** The minimal window event surface these providers need (the global `window` satisfies it). */
export interface WindowEvents {
  addEventListener(type: string, listener: (event: Event) => void): void;
  removeEventListener(type: string, listener: (event: Event) => void): void;
}

// Describe a thrown value (the unhandledrejection `reason`, or an `error` event's `.error`): summary
// from the message (or the error name), and a path-scrubbed, dialect-dispatched stack description.
function describeErrorBase(
  value: unknown,
  origins?: AsyncOriginReporting,
): { summary: string; description?: string } {
  if (isErrorLike(value)) {
    const summary = errorSummary(value);
    const stack = stackOf(value);
    const frames = stack ? parseStack(stack) : [];
    if (frames.length > 0) {
      // Stamp source-map debug-IDs (when a build injected them) so the report can symbolicate.
      applyDebugIds(frames, { parseStack });
      return { summary, description: formatStack(frames) };
    }
    // No frames of its own (no stack, or only the `Name: message` header Chromium gives an async DOMException): an async platform
    // rejection (`video.play()`). Where the call was made, and on what, if the recorder saw it.
    const located = describeOrigin(value, origins);
    // Still nothing: a failed dynamic import, or an engine that reports a location instead of a stack (see stackless-error-context).
    return withStacklessContext(value, summary, located);
  }
  // A value that is not an `Error` here may still be a platform rejection (a DOMException from another realm is not `instanceof Error`):
  // the recorder keys by reason, so it answers for an object too.
  const located =
    (typeof value === 'object' && value !== null) || typeof value === 'function'
      ? describeOrigin(value as object, origins)
      : undefined;
  return located === undefined
    ? { summary: describeThrown(value) }
    : { summary: describeThrown(value), description: located };
}

/** The description of a thrown value, plus the members of an `AggregateError` (`Promise.any`) as `Suppressed:` lines. */
function describeError(
  value: unknown,
  origins?: AsyncOriginReporting,
): { summary: string; description?: string } {
  const base = describeErrorBase(value, origins);
  const description = withSuppressed(base.description, value);
  return description === undefined
    ? { summary: base.summary }
    : { summary: base.summary, description };
}

function withStacklessContext(
  value: unknown,
  summary: string,
  located: string | undefined,
): { summary: string; description?: string } {
  const frames = stacklessFrames(value);
  const parts = [
    located,
    frames.length > 0 ? formatStack(frames).trimEnd() : undefined,
    describeStacklessContext(value),
  ].filter((part) => part !== undefined && part !== '');
  return parts.length === 0 ? { summary } : { summary, description: parts.join('\n') };
}

function describeOrigin(value: object, origins?: AsyncOriginReporting): string | undefined {
  if (origins === undefined) {
    return undefined;
  }
  const frames = origins.enrichFrames(value, []);
  const text = [
    frames.length > 0 ? formatStack(frames).trimEnd() : undefined,
    origins.describeTarget(value),
  ]
    .filter((part) => part !== undefined)
    .join('\n');
  return text === '' ? undefined : text;
}

/** Structured crash.json from a thrown value — `handled: false` (uncaught). A non-Error gets a
 *  synthetic exception rather than nothing. Uses the browser's multi-engine stack parser. */
function crashOf(
  value: unknown,
  origins?: AsyncOriginReporting,
  /** Where the host says it happened, used ONLY when nothing else located the value (an `error` event's filename:lineno:colno). */
  fallbackFrames?: readonly StackFrame[],
): CrashJson {
  // The async-origin enricher first (a platform rejection's call site), then the stackless context for what is still empty.
  const enrich = createBrowserFrameEnricher(origins?.enrichFrames);
  return buildCrashJson(value, {
    parseStack,
    handled: false,
    enrichFrames:
      fallbackFrames === undefined
        ? enrich
        : (error, frames, info) => {
            const located = enrich(error, frames, info);
            return located.length === 0 && (info?.depth ?? 0) === 0
              ? fallbackFrames.map((frame) => ({ ...frame }))
              : located;
          },
  });
}

/** The frame an `error` event with no thrown value knows about: its `filename:lineno:colno`, path-scrubbed and
 *  stamped with the source-map debug-ID of the bundle it names (when a build injected one). */
function errorEventFrame(event: ErrorEvent): StackFrame {
  const frame = parseLocation(`${event.filename}:${event.lineno}:${event.colno}`);
  applyDebugIds([frame], { parseStack });
  return frame;
}

/**
 * The crash for an `error` event. Prefer the thrown value; when the event carries none — a cross-origin
 * "Script error." has no `.error` — synthesise the exception from what the EVENT knows (its message and
 * `filename:lineno:colno`) rather than from the absent value, whose synthetic form would say only
 * "Null". This is the same information the description already falls back to.
 */
function crashOfErrorEvent(event: ErrorEvent, origins?: AsyncOriginReporting): CrashJson {
  if (event.error != null) {
    // The event ALSO knows where it fired: the location of last resort for a thrown string/object (no stack) or an Error with none.
    return crashOf(event.error, origins, event.filename ? [errorEventFrame(event)] : undefined);
  }
  if (event.filename) {
    // As a caller-site frame of a non-Error, so it takes the SAME conversion a real stack's frames do: the structured
    // position AND the `debug_id` the worker symbolicates by (a hand-built `{ trace, user }` carried neither).
    const crash = buildCrashJson(
      { message: event.message },
      { parseStack, handled: false, syntheticFrames: [errorEventFrame(event)] },
    );
    crash.exception.name = 'Error';
    if (!event.message) {
      // The carrier object has no message to show, and its JSON would be shipped as the reason instead.
      delete crash.exception.reason;
    }
    return crash;
  }
  // A cross-origin "Script error." has neither a thrown value nor a filename, and the page cannot learn
  // more (hiding that is the point of the restriction). An issue is grouped on its frames, so ZERO
  // frames made every occurrence an issue of its own. One fixed frame makes them one issue. There is
  // no file, so nothing to symbolicate and no debug-id to attach.
  const crash = crashOf(new Error(event.message));
  crash.exception.name = 'Error';
  crash.exception.frames = [{ trace: 'at <cross-origin script>', user: true }];
  return crash;
}

// Describe an ErrorEvent: prefer the thrown value (`event.error`); when it's absent (a cross-origin
// "Script error." carries none), fall back to the event message + a synthetic frame from
// filename:lineno:colno (path-scrubbed via parseLocation); with no filename (opaque) the description is the
// best-effort attribution text (cross-origin-attribution), when there is any.
function describeErrorEvent(
  event: ErrorEvent,
  origins?: AsyncOriginReporting,
  opaqueContext?: () => string | undefined,
): { summary: string; description?: string } {
  if (event.error != null) {
    const described = describeError(event.error, origins);
    // Nothing located the thrown value itself (a string, an object, an Error with no frames): the event's own position is the trace.
    return described.description === undefined && event.filename
      ? { ...described, description: formatStack([errorEventFrame(event)]) }
      : described;
  }
  // No thrown value and no message: the crash is named `Error` (crashOfErrorEvent), and so is the summary, never `''`.
  const summary = event.message || 'Error';
  if (event.filename) {
    return { summary, description: formatStack([errorEventFrame(event)]) };
  }
  // Opaque: non-authoritative attribution (candidate third-party hosts, a recent failed request, a CORS hint).
  const attribution = opaqueContext?.();
  return attribution === undefined ? { summary } : { summary, description: attribution };
}

/** The surfaces of the window the error came from (never another realm's); an absent or throwing one is omitted. */
function windowAttributionEnv(win: WindowEvents): RejectionContextEnv {
  const w = win as Partial<RejectionContextEnv>;
  try {
    return {
      performance: w.performance,
      location: w.location,
      document: w.document,
      navigator: w.navigator,
    };
  } catch {
    return {};
  }
}

abstract class BrowserWindowDetectionProvider extends DetectionProviderBase {
  protected abstract readonly event: 'error' | 'unhandledrejection';
  readonly #win: WindowEvents;
  protected readonly origins: AsyncOriginReporting | undefined;
  // CONTAINED at the listener itself, which is where the browser calls in. `error` and
  // `unhandledrejection` fire exactly when the page is already in trouble, and the event is entirely
  // page-supplied — `ErrorEvent.error` is whatever the app threw (commonly not an Error), and a getter on
  // it can throw. An escape here does not cost one report: the browser turns a throwing listener into
  // ANOTHER `error` event, which this same listener handles, which can throw again — a loop at the page's
  // worst moment. Subclasses stay free of try/catch, so the guarantee cannot be forgotten by a new one.
  readonly #handler = (event: Event): void => {
    neverThrow(() => this.onDetected(event));
  };

  readonly #early: EarlyErrorBuffer | undefined;

  constructor(win: WindowEvents, origins?: AsyncOriginReporting, early?: EarlyErrorBuffer) {
    super();
    this.#win = win;
    this.origins = origins;
    this.#early = early;
  }

  protected onStart(): void {
    this.#win.addEventListener(this.event, this.#handler);
    // Events the page raised while `launch()` was still being built (nobody was listening yet), in order.
    for (const event of this.#early?.take(this.event) ?? []) {
      // Contained PER EVENT, selection included: `take()` already emptied the buffer, so one hostile event
      // (a throwing `error` getter) must not cost the valid events after it.
      neverThrow(() => {
        if (this.shouldReplay(event)) {
          this.#handler(event);
        }
      });
    }
  }

  protected override onStop(): void {
    this.#win.removeEventListener(this.event, this.#handler);
  }

  /** Whether a buffered early event is replayed: the window error provider declines the one shape it cannot classify yet, the
   *  rejection provider a rejection the page already caught (see there). */
  protected abstract shouldReplay(event: Event): boolean;

  protected abstract onDetected(event: Event): void;
}

// Chrome/Firefox fire these on `window` for a ResizeObserver delivery that was only deferred to the next frame: a
// stackless notice (`error` is null), not an application failure. Matched as the whole message (a trailing period
// is tolerated) and only when no Error object was thrown, so a real throw carrying the same text still reports.
const BENIGN_RESIZE_OBSERVER_MESSAGES: ReadonlySet<string> = new Set([
  'ResizeObserver loop completed with undelivered notifications',
  'ResizeObserver loop limit exceeded',
]);

function isBenignResizeObserverNotice(event: ErrorEvent): boolean {
  if (event.error !== null && event.error !== undefined) {
    return false;
  }
  const message = event.message;
  return (
    typeof message === 'string' &&
    BENIGN_RESIZE_OBSERVER_MESSAGES.has(message.endsWith('.') ? message.slice(0, -1) : message)
  );
}

class WindowErrorProvider extends BrowserWindowDetectionProvider {
  readonly name = 'browser-window-error';
  readonly controllingOption = BugseeOption.DetectCrash;
  protected readonly event = 'error' as const;
  readonly #failures: ReturnType<typeof createFailureTracker>;
  readonly #window: WindowEvents;
  readonly #network: NetworkSource | undefined;
  #offNetwork: (() => void) | undefined;
  readonly #workerSessions: WorkerSessionObserver | undefined;

  constructor(
    win: WindowEvents,
    origins?: AsyncOriginReporting,
    network?: NetworkSource,
    workerSessions?: WorkerSessionObserver,
    early?: EarlyErrorBuffer,
  ) {
    super(win, origins, early);
    this.#window = win;
    this.#workerSessions = workerSessions;
    this.#failures = createFailureTracker(undefined, () => {
      const env = windowAttributionEnv(win);
      // Relative request URLs resolve against the document base URL (`<base href>`), not the page URL.
      return env.document?.baseURI ?? env.location?.href;
    });
    this.#network = network;
  }

  protected override onStart(): void {
    // The observer and the network feed come up before the early replay, so the replay starts from a fully wired provider.
    this.#workerSessions?.start();
    // Feeds the attribution of an opaque cross-origin error: hosts with a failed request just before it.
    this.#offNetwork = this.#network?.onAny((stage, event) => this.#failures.observe(stage, event));
    super.onStart();
  }

  /** The page's echo of a worker error (no thrown value, the worker script as the file) can only be told from the
   *  page's own error once the observer has learned, from asynchronous replies to the `who` it posts at start,
   *  which workers run Bugsee (those file the crash themselves, #265). That has not happened at replay time, and
   *  reporting would double-report such a worker's crash, while waiting for the replies would lose the crash of a
   *  worker that threw BEFORE its own launch. Such an early echo is therefore NOT replayed: exactly what happened
   *  to it before the early buffer existed, so nothing regresses. A page error that carries a thrown value, and an
   *  opaque cross-origin error with no file, are unaffected. */
  protected override shouldReplay(event: Event): boolean {
    const e = event as ErrorEvent;
    return !(this.#workerSessions !== undefined && e.error == null && Boolean(e.filename));
  }

  protected override onStop(): void {
    super.onStop();
    this.#workerSessions?.stop();
    this.#offNetwork?.();
    this.#offNetwork = undefined;
    this.#failures.clear();
  }

  protected onDetected(event: Event): void {
    const errorEvent = event as ErrorEvent;
    // The browser echoes a dedicated worker's uncaught error on the page (`error` null: it crossed a realm). When
    // that worker runs Bugsee it files the crash itself, so this copy would be a duplicate (#265).
    if (errorEvent.error == null && this.#workerSessions?.owns(errorEvent.filename) === true) {
      return;
    }
    if (isBenignResizeObserverNotice(errorEvent)) {
      return;
    }
    const { summary, description } = describeErrorEvent(errorEvent, this.origins, () =>
      describeOpaqueScriptError(windowAttributionEnv(this.#window), this.#failures),
    );
    // The thrown value (absent for a cross-origin "Script error." → no crash.json).
    const crash = crashOfErrorEvent(errorEvent, this.origins);
    this.handleReportingRequest(
      this.createCrashReport({
        mechanism: 'uncaught',
        summary,
        ...(description !== undefined ? { description } : {}),
        ...(crash !== undefined ? { crash } : {}),
        // The object itself: when a wrapper already reported it with logException, this is not a second report.
        ...(errorEvent.error != null ? { thrown: errorEvent.error } : {}),
      }),
    );
  }
}

class WindowUnhandledRejectionProvider extends BrowserWindowDetectionProvider {
  readonly name = 'browser-unhandled-rejection';
  readonly controllingOption = BugseeOption.DetectCrash;
  protected readonly event = 'unhandledrejection' as const;
  readonly #window: WindowEvents;
  readonly #network: NetworkSource | undefined;
  readonly #failures: ReturnType<typeof createFailureTracker>;
  #offNetwork: (() => void) | undefined;
  readonly #late: LateRejectionRegistry | undefined;
  readonly #earlyBuffer: EarlyErrorBuffer | undefined;
  #caughtEarly: WeakSet<object> | undefined;
  readonly #onLateHandled: ((breadcrumb: BreadcrumbInput) => void) | undefined;
  // Contained like the main listener: it runs when the page attaches a handler, and must never throw into the page.
  readonly #lateHandler = (event: Event): void => {
    neverThrow(() => {
      const crumb = this.#late?.handled((event as PromiseRejectionEvent).promise);
      if (crumb !== undefined) {
        this.#onLateHandled?.(crumb);
      }
    });
  };

  constructor(
    win: WindowEvents,
    origins?: AsyncOriginReporting,
    early?: EarlyErrorBuffer,
    network?: NetworkSource,
    onLateHandled?: (breadcrumb: BreadcrumbInput) => void,
    now: () => number = () => Date.now(),
  ) {
    super(win, origins, early);
    this.#onLateHandled = onLateHandled;
    this.#earlyBuffer = early;
    // Not on a zone.js page: a registered `rejectionhandled` listener makes it deliver unhandled rejections again (see hasZoneJs).
    this.#late =
      onLateHandled === undefined || hasZoneJs(win) ? undefined : createLateRejectionRegistry(now);
    this.#window = win;
    this.#network = network;
    this.#failures = createFailureTracker(undefined, () => {
      const env = windowAttributionEnv(win);
      return env.document?.baseURI ?? env.location?.href;
    });
  }

  protected override onStart(): void {
    // Feeds the context of a rejection nothing located: the hosts of requests that failed just before it.
    this.#offNetwork = this.#network?.onAny((stage, event) => this.#failures.observe(stage, event));
    // The rejections the page already caught while nothing listened were never reported: they are not replayed (see shouldReplay). Not on a
    // zone.js page, where no early `rejectionhandled` was buffered (see hasZoneJs): there such a rejection is replayed as before.
    this.#caughtEarly = new WeakSet<object>();
    for (const event of this.#earlyBuffer?.take('rejectionhandled') ?? []) {
      neverThrow(() => {
        const promise = (event as PromiseRejectionEvent).promise;
        if (typeof promise === 'object' && promise !== null) {
          this.#caughtEarly?.add(promise);
        }
      });
    }
    if (this.#late !== undefined) {
      this.#window.addEventListener('rejectionhandled', this.#lateHandler);
    }
    super.onStart();
    this.#caughtEarly = undefined; // only the replay above reads it
  }

  /** A rejection the page handled before this provider started (`rejectionhandled` buffered with it) was not unhandled for long enough
   *  to report: it is dropped before it is built, the one place a late catch can still withdraw a report. */
  protected override shouldReplay(event: Event): boolean {
    const promise = (event as PromiseRejectionEvent).promise;
    return !(typeof promise === 'object' && promise !== null && this.#caughtEarly?.has(promise));
  }

  protected override onStop(): void {
    super.onStop();
    this.#caughtEarly = undefined;
    this.#window.removeEventListener('rejectionhandled', this.#lateHandler);
    this.#late?.clear();
    this.#offNetwork?.();
    this.#offNetwork = undefined;
    this.#failures.clear();
  }

  protected onDetected(event: Event): void {
    const reason = (event as PromiseRejectionEvent).reason;
    // With no pristine `then` the recorder could only key the origin by the PROMISE (the event carries it too): link it to the reason.
    this.origins?.adoptPromise(reason, (event as PromiseRejectionEvent).promise);
    const { value, errorEvent: found, reason: carried } = rejectionOf(reason);
    let errorEvent = found as ErrorEvent | undefined;
    let described: ReturnType<typeof describeError> | undefined;
    let crash: CrashJson | undefined;
    if (errorEvent !== undefined) {
      // An object that only CLAIMS to be an ErrorEvent (a forged tag, a Proxy) can throw from any field the window-error helpers read: it is
      // then reported as the plain value it is, never lost.
      try {
        described = describeErrorEvent(errorEvent, this.origins);
        crash = crashOfErrorEvent(errorEvent, this.origins);
      } catch {
        errorEvent = undefined;
      }
    }
    if (errorEvent === undefined) {
      described = describeError(value, this.origins);
      crash = crashOf(value, this.origins);
    }
    const { summary } = described as NonNullable<typeof described>;
    // Nothing located it (a thrown string, a bare object, an Event): the code that rejected it cannot be named, so say what the page knows
    // and label the structure of the reason (searchable, no built-in list of noisy sources: an `ignoreErrors` rule is the user's).
    // The hook may still have located a PRIMITIVE reason (its call-site frames are in crash.json): that is the description, not "cannot be named".
    const own = (described as NonNullable<typeof described>).description;
    const where = own ?? rejectedAtDescription(crash);
    const unlocated = where === undefined;
    const description = unlocated
      ? describeUnlocatedRejection(value, windowAttributionEnv(this.#window), this.#failures)
      : where;
    // The label classifies what the rejection CARRIED (a CustomEvent's inner reason), not the wrapper it arrived in.
    const label = own === undefined ? rejectionLabel(carried) : undefined;
    const taken = this.handleReportingRequest(
      this.createErrorReport({
        mechanism: 'unhandledrejection',
        summary,
        ...(description !== undefined ? { description } : {}),
        ...(crash !== undefined ? { crash } : {}),
        ...(label !== undefined ? { labels: [label] } : {}),
        thrown: reason, // the object itself: one already reported with logException is not reported again
      }),
    );
    // A report the client dropped is not one a late handler contradicts. The report itself cannot be withdrawn (it is submitted
    // synchronously), so a late handler is told as a breadcrumb (see late-rejection-registry).
    if (taken) {
      this.#late?.register((event as PromiseRejectionEvent).promise);
    }
  }
}

/** Detect a window `error` event and report it as a crash. */
export function createWindowErrorProvider(
  win: WindowEvents = window,
  origins?: AsyncOriginReporting,
  network?: NetworkSource,
  /** Workers that run Bugsee themselves: their echoed uncaught errors are not reported a second time. */
  workerSessions?: WorkerSessionObserver,
  early?: EarlyErrorBuffer,
): DetectionProvider {
  return new WindowErrorProvider(win, origins, network, workerSessions, early);
}

/** Detect a window `unhandledrejection` event and report it as an error. */
export function createUnhandledRejectionProvider(
  win: WindowEvents = window,
  origins?: AsyncOriginReporting,
  early?: EarlyErrorBuffer,
  /** The network capture, for the recently failed requests a rejection nothing located is reported with. */
  network?: NetworkSource,
  /** Told when the page handles, after the fact, a rejection that was already reported (`rejectionhandled`): a breadcrumb. */
  onLateHandled?: (breadcrumb: BreadcrumbInput) => void,
  /** The clock of the late-handling window (milliseconds). */
  now?: () => number,
): DetectionProvider {
  return new WindowUnhandledRejectionProvider(win, origins, early, network, onLateHandled, now);
}
