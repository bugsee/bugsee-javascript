import process from 'node:process';
import type { AsyncOriginReporting } from '@bugsee/capture';
import type {
  CrashJson,
  DetectionProvider,
  ReportingRequest,
  ReportingRequestInit,
} from '@bugsee/core';
import {
  buildCrashJson,
  DetectionProviderBase,
  describeThrown,
  errorSummary,
  exemptFromFloodControl,
  type FrameEnricher,
  formatStack,
  isErrorLike,
  neverThrow,
  parseV8Stack,
  plainRejectionValue,
  rejectedAtDescription,
  rejectionLabel,
  stackOf,
  unlocatedRejectionLine,
  withSuppressed,
} from '@bugsee/core';
import { BugseeOption } from '@bugsee/protocol';
import { ObjectAssign } from '@bugsee/util';
import { describeModuleLoadFailure, withModuleLoadFrames } from './module-load-failure';
import { markOwnHandler } from './process-policy';

// Node crash/error detection providers (the globalErrorInterceptor equivalent on Node).
// Each subscribes to a process event and submits a ReportingRequest via DetectionProviderBase:
// uncaughtException → crash (mechanism 'uncaught') when the process will END (see willExit), else an unhandled error (same mechanism);
// unhandledRejection → error (mechanism 'unhandledrejection'). They DETECT + submit only; the flush-then-exit policy (uncaught: flush
// then process.exit(1) when sole handler; rejection: warn, stay alive — the Sentry/Bugsnag standard)
// is installed by launch(), where flush + options are available. The process emitter is injectable
// for tests. Uses the listening `uncaughtException` event (not the observe-only monitor) so launch
// gets the async window to flush before exit.

/** The minimal process event surface these providers need (the global `process` satisfies it). */
export interface ProcessEvents {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  off(event: string, listener: (...args: unknown[]) => void): unknown;
}

function describeErrorBase(value: unknown): { summary: string; description?: string } {
  if (isErrorLike(value)) {
    const summary = errorSummary(value);
    // A failed module load: the failed module first (the runtime's own stack is loader internals, or absent in Bun), then whatever
    // stack there is.
    const moduleFailure = describeModuleLoadFailure(value);
    const stack = stackOf(value);
    const frames = stack ? formatStack(parseV8Stack(stack)) : undefined;
    const description = [moduleFailure, frames]
      .filter((part) => part !== undefined && part !== '')
      .join('\n');
    return description === '' ? { summary } : { summary, description };
  }
  return { summary: describeThrown(value) };
}

/** The description of a thrown value, plus the members of an `AggregateError` (`Promise.any`) as `Suppressed:` lines. */
function describeError(value: unknown): { summary: string; description?: string } {
  const base = describeErrorBase(value);
  const description = withSuppressed(base.description, value);
  return description === undefined
    ? { summary: base.summary }
    : { summary: base.summary, description };
}

/**
 * Structured crash.json (SC3) from an uncaught value — `handled: false`. Always yields a crash.json (a non-Error gets a marker frame).
 *
 * `enrichFrames` has to be threaded in here rather than left to the client. This path builds its OWN
 * crash.json and never passes through `logException`, so a frame enricher configured on the client was
 * silently skipped for every UNCAUGHT crash — which is the case local variables exist for. Unit tests
 * could not see it: they drive `logException`, which does go through the client.
 */
function crashOf(value: unknown, enrichFrames?: FrameEnricher): CrashJson | undefined {
  return buildCrashJson(value, {
    parseStack: parseV8Stack,
    handled: false,
    enrichFrames: withModuleLoadFrames(enrichFrames),
  });
}

/**
 * Asked per report: will THIS event end the process? (The policy launch installs: the host's handlers, the exit options, Node's flags.)
 * `spend`, when present, is called once a report marked fatal is SENT (see {@link createFatalLatch}).
 */
export type FatalPredicate = (() => boolean) & {
  spend?: () => void;
  /**
   * The same question WITHOUT the once-per-process latch: "will this event end the process?". The latch answers false for the 2nd..nth
   * exception thrown inside the flush window, but the process still dies, so the crash/error classification asks this one.
   */
  exits?: () => boolean;
};

/**
 * A once-per-process latch over {@link FatalPredicate}s: only the first process-ending report SENT is exempt. The process exits only
 * after a flush window (`shutdownTimeoutMs`), and every uncaught exception thrown inside it (an interval that keeps throwing) would
 * otherwise answer fatal too and bypass flood control. Share ONE latch between the uncaught-exception and the rejection provider: both
 * end the same process. The latch is spent when the exempt report is COMMITTED (review on #346), not when it is asked: a first fatal
 * report the application filters (`ignoreErrors`, `before` returning null) never left, so the next one in the window is still exempt.
 * A predicate that throws spends nothing (the provider reads the throw as "not fatal").
 */
export function createFatalLatch(): (isFatal: () => boolean) => FatalPredicate {
  let spent = false;
  const spend = (): void => {
    spent = true;
  };
  return (isFatal) => ObjectAssign(() => !spent && isFatal(), { spend, exits: isFatal });
}

abstract class NodeProcessDetectionProvider extends DetectionProviderBase {
  protected abstract readonly event: 'uncaughtException' | 'unhandledRejection';
  protected readonly enrichFrames: FrameEnricher | undefined;
  readonly #proc: ProcessEvents;
  readonly #isFatal: FatalPredicate | undefined;
  // The last report filed as a surviving error: what a non-zero exit may turn into a crash.
  #pending:
    | { readonly request: ReportingRequest; readonly init: DetectedInit; readonly at: number }
    | undefined;
  protected readonly now: () => number;
  // Marked as Bugsee-owned so the process policy can tell OUR listeners from the host's — the SDK installs
  // more than one listener per event, so a raw count cannot answer "does the host handle this too?".
  readonly #handler = markOwnHandler((value: unknown, extra?: unknown): void => {
    // Never throw out of a process listener: a throw inside `uncaughtException` is itself fatal, and our detection is best-effort.
    neverThrow(() => this.onDetected(value, extra));
  });

  constructor(
    proc: ProcessEvents,
    enrichFrames?: FrameEnricher,
    isFatal?: FatalPredicate,
    now: () => number = () => performance.now(),
  ) {
    super();
    this.now = now;
    this.#proc = proc;
    this.enrichFrames = enrichFrames;
    this.#isFatal = isFatal;
  }

  /**
   * Will this event end the process? Asked BEFORE the report is built, because the answer decides its type. `undefined` (no predicate
   * wired, or one that throws) means "unknown": the caller keeps the legacy answer.
   */
  protected willExit(): boolean | undefined {
    const ask = this.#isFatal?.exits ?? this.#isFatal;
    if (ask === undefined) return undefined;
    try {
      return ask() === true;
    } catch {
      return undefined;
    }
  }

  /**
   * Submit a report; the one that ENDS the process is the reason it died, so flood control never drops it. launch passes a predicate
   * behind {@link createFatalLatch}, so only the first such report SENT is exempt (later ones in the flush window are limited). A predicate
   * that throws answers "not fatal": the report is still sent, only limited.
   */
  protected submit(request: ReportingRequest): void {
    let fatal = false;
    try {
      fatal = this.#isFatal?.() === true;
    } catch {
      fatal = false;
    }
    this.handleReportingRequest(
      fatal ? exemptFromFloodControl(request, this.#isFatal?.spend) : request,
    );
  }

  protected onStart(): void {
    this.#proc.on(this.event, this.#handler);
  }

  protected override onStop(): void {
    this.#proc.off(this.event, this.#handler);
    this.#pending = undefined;
  }

  /** The time, for the upgrade window. A clock that throws costs only the optional upgrade, never the report. */
  protected detectedAt(): number | undefined {
    try {
      return this.now();
    } catch {
      return undefined;
    }
  }

  /** `request` was filed as a surviving error: keep it for {@link upgradeOnExit}. A newer event replaces or drops it. */
  protected remember(request?: ReportingRequest, init?: DetectedInit, at?: number): void {
    this.#pending =
      request !== undefined && init !== undefined && at !== undefined
        ? { request, init, at }
        : undefined;
  }

  upgradeOnExit(code: unknown): void {
    const pending = this.#pending;
    if (pending === undefined || typeof code !== 'number' || code === 0) return;
    this.#pending = undefined;
    // Bounded: a report still unread long after it was filed (a pipeline backed up behind a slow upload) says nothing about why the
    // process dies now, and an exit that late is more likely someone else's.
    neverThrow(() => {
      if (this.now() - pending.at > UPGRADE_ON_EXIT_WINDOW_MS) return;
      this.handleReportingRequest(
        this.createCrashReport({ ...pending.init, upgradeOf: pending.request }),
      );
    });
  }

  /** `extra` is the event's second argument: the rejected promise for `unhandledRejection`, the origin for `uncaughtException`. */
  protected abstract onDetected(value: unknown, extra?: unknown): void;
}

/** How soon after an uncaught exception a non-zero exit still counts as its death (the default flush budget). */
export const UPGRADE_ON_EXIT_WINDOW_MS = 3000;

type DetectedInit = Omit<ReportingRequestInit, 'source'> & {
  mechanism: 'uncaught' | 'unhandledrejection';
};

/** The uncaught-exception detector, plus the hook launch calls from the process `exit` event. */
export type ProcessErrorDetection = DetectionProvider & {
  /**
   * The process is exiting with `code`. A non-zero code after an uncaught exception this detector filed as a SURVIVING error means the
   * host's own listener ended the process (`process.exit(1)` called synchronously in it; a non-zero `exitCode` or a delayed exit
   * usually finds the report already read): the report becomes the crash it was. Only the LAST such report, once; core upgrades it if assembly has not read it yet, and leaves it alone otherwise.
   * Two bounds: the report must still be unread (core), and the exit must come within {@link UPGRADE_ON_EXIT_WINDOW_MS} of the
   * exception (assembly is serialized behind earlier uploads, so "unread" alone can stay true for seconds). Never throws.
   */
  upgradeOnExit(code: unknown): void;
};

class UncaughtExceptionProvider extends NodeProcessDetectionProvider {
  readonly name = 'node-uncaught-exception';
  readonly controllingOption = BugseeOption.DetectCrash;
  protected readonly event = 'uncaughtException' as const;
  readonly #isHandedOver: (thrown: unknown) => boolean;
  #detections = 0; // counts detections: a nested one (a `before` hook that throws again) outranks the outer one that is still filing

  constructor(
    proc: ProcessEvents,
    enrichFrames?: FrameEnricher,
    isFatal?: FatalPredicate,
    now?: () => number,
    isHandedOver: (thrown: unknown) => boolean = () => false,
  ) {
    super(proc, enrichFrames, isFatal, now);
    this.#isHandedOver = isHandedOver;
  }

  protected onDetected(thrown: unknown): void {
    // A newer exception supersedes the pending one FIRST (before anything here can throw): it is the one the process is dying of.
    this.remember();
    // A rejection the SDK handed to the host's handling: already filed, as a rejection.
    if (this.#isHandedOver(thrown)) return;
    const detection = ++this.#detections;
    // The window runs from the exception, not from the end of its filing (`before` hooks and marker writes take time).
    const at = this.detectedAt();
    const value = plainRejectionValue(thrown);
    const { summary, description } = describeError(value);
    const crash = crashOf(value, this.enrichFrames);
    // "Crash" means the process died. When a host `uncaughtException` listener exists, or `exitOnUncaught: false`, the process
    // survives and this is an UNHANDLED ERROR (type `error`, `handled: false`, mechanism `uncaught`), as for a browser `onerror`.
    // Decided here, before the report is built. Unknown (no predicate) keeps the crash. A host listener that then ends the process
    // (`process.exit(1)`) is caught by `upgradeOnExit`.
    const init: DetectedInit = {
      mechanism: 'uncaught' as const,
      summary,
      ...(description !== undefined ? { description } : {}),
      ...(crash !== undefined ? { crash } : {}),
      thrown, // the object itself: one already reported with logException is not reported again
    };
    if (this.willExit() === false) {
      const request = this.createErrorReport(init);
      this.submit(request);
      // After the submit; and only if no newer exception was detected meanwhile (a nested one is the one the process is dying of).
      if (detection === this.#detections) this.remember(request, init, at);
    } else {
      this.submit(this.createCrashReport(init));
    }
  }
}

class UnhandledRejectionProvider extends NodeProcessDetectionProvider {
  readonly name = 'node-unhandled-rejection';
  readonly controllingOption = BugseeOption.DetectCrash;
  protected readonly event = 'unhandledRejection' as const;
  readonly #origins: Pick<AsyncOriginReporting, 'adoptPromise'> | undefined;

  readonly #handsToHost: () => boolean;

  constructor(
    proc: ProcessEvents,
    enrichFrames?: FrameEnricher,
    origins?: Pick<AsyncOriginReporting, 'adoptPromise'>,
    isFatal?: FatalPredicate,
    now?: () => number,
    handsToHost: () => boolean = () => false,
  ) {
    super(proc, enrichFrames, isFatal, now);
    this.#origins = origins;
    this.#handsToHost = handsToHost;
  }

  protected onDetected(thrown: unknown, promise?: unknown): void {
    // Node hands the rejected promise as the second argument: when a reason was re-wrapped on the way, the promise still points at where
    // it was rejected. `adoptPromise` never throws, and a recorder failure must not lose the report.
    neverThrow(() => this.#origins?.adoptPromise(thrown, promise));
    const value = plainRejectionValue(thrown);
    const described = describeError(value);
    const { summary } = described;
    // Nothing located it: say what it was, and label the structure of the reason (searchable; no built-in list of noisy sources).
    const crash = crashOf(value, this.enrichFrames);
    // The recorder's call-site frames (`origin: 'call'`) say WHERE a stackless reason was rejected: put it in words too, since a reader
    // of the description (not the crash.json) would otherwise see only that the value was unlocated.
    const where = rejectedAtDescription(crash);
    // A located rejection does not also claim "the code that rejected it cannot be named".
    const description = described.description ?? where ?? unlocatedRejectionLine(value);
    const label = rejectionLabel(thrown); // none for an Error: it carries its own stack
    this.remember();
    // Asked before the filing, as the type of the report is for an exception: the host's handling still stands as it was.
    let handsToHost = false;
    neverThrow(() => {
      handsToHost = this.#handsToHost();
    });
    const at = this.detectedAt();
    const init: DetectedInit = {
      mechanism: 'unhandledrejection',
      summary,
      description,
      ...(crash !== undefined ? { crash } : {}),
      ...(label !== undefined ? { labels: [label] } : {}),
      thrown, // the object itself: one already reported with logException is not reported again
    };
    const request = this.createErrorReport(init);
    this.submit(request);
    // Handed to the host's `uncaughtException` handling: if that ends the process, this is the crash.
    if (handsToHost) this.remember(request, init, at);
  }
}

/** Detect `uncaughtException`: a crash when the process will end, otherwise an unhandled error. */
export function createUncaughtExceptionProvider(
  proc: ProcessEvents = process,
  enrichFrames?: FrameEnricher,
  isFatal?: FatalPredicate,
  now?: () => number,
  isHandedOver?: (thrown: unknown) => boolean,
): ProcessErrorDetection {
  return new UncaughtExceptionProvider(proc, enrichFrames, isFatal, now, isHandedOver);
}

/** Detect `unhandledRejection` and report it as an error. */
export function createUnhandledRejectionProvider(
  proc: ProcessEvents = process,
  enrichFrames?: FrameEnricher,
  origins?: Pick<AsyncOriginReporting, 'adoptPromise'>,
  isFatal?: FatalPredicate,
  now?: () => number,
  handsToHost?: () => boolean,
): ProcessErrorDetection {
  return new UnhandledRejectionProvider(proc, enrichFrames, origins, isFatal, now, handsToHost);
}
