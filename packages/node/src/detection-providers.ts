import process from 'node:process';
import type { AsyncOriginReporting } from '@bugsee/capture';
import type { CrashJson, DetectionProvider } from '@bugsee/core';
import {
  buildCrashJson,
  DetectionProviderBase,
  describeThrown,
  type FrameEnricher,
  formatStack,
  isErrorLike,
  neverThrow,
  parseV8Stack,
  plainRejectionValue,
  rejectionLabel,
  stackOf,
  stringField,
  unlocatedRejectionLine,
  withSuppressed,
} from '@bugsee/core';
import { BugseeOption } from '@bugsee/protocol';
import { describeModuleLoadFailure, withModuleLoadFrames } from './module-load-failure';
import { markOwnHandler } from './process-policy';

// Node crash/error detection providers (the globalErrorInterceptor equivalent on Node).
// Each subscribes to a process event and submits a ReportingRequest via DetectionProviderBase:
// uncaughtException → crash (mechanism 'uncaught'), unhandledRejection → error (mechanism
// 'unhandledrejection'). They DETECT + submit only; the flush-then-exit policy (uncaught: flush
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
    const summary = stringField(value, 'message') || stringField(value, 'name');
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

const MAX_CALL_FRAMES = 10;

abstract class NodeProcessDetectionProvider extends DetectionProviderBase {
  protected abstract readonly event: 'uncaughtException' | 'unhandledRejection';
  protected readonly enrichFrames: FrameEnricher | undefined;
  readonly #proc: ProcessEvents;
  // Marked as Bugsee-owned so the process policy can tell OUR listeners from the host's — the SDK installs
  // more than one listener per event, so a raw count cannot answer "does the host handle this too?".
  readonly #handler = markOwnHandler((value: unknown, extra?: unknown): void => {
    // Never throw out of a process listener: a throw inside `uncaughtException` is itself fatal, and our detection is best-effort.
    neverThrow(() => this.onDetected(value, extra));
  });

  constructor(proc: ProcessEvents, enrichFrames?: FrameEnricher) {
    super();
    this.#proc = proc;
    this.enrichFrames = enrichFrames;
  }

  protected onStart(): void {
    this.#proc.on(this.event, this.#handler);
  }

  protected override onStop(): void {
    this.#proc.off(this.event, this.#handler);
  }

  /** `extra` is the event's second argument: the rejected promise for `unhandledRejection`, the origin for `uncaughtException`. */
  protected abstract onDetected(value: unknown, extra?: unknown): void;
}

class UncaughtExceptionProvider extends NodeProcessDetectionProvider {
  readonly name = 'node-uncaught-exception';
  readonly controllingOption = BugseeOption.DetectCrash;
  protected readonly event = 'uncaughtException' as const;

  protected onDetected(thrown: unknown): void {
    const value = plainRejectionValue(thrown);
    const { summary, description } = describeError(value);
    const crash = crashOf(value, this.enrichFrames);
    this.handleReportingRequest(
      this.createCrashReport({
        mechanism: 'uncaught',
        summary,
        ...(description !== undefined ? { description } : {}),
        ...(crash !== undefined ? { crash } : {}),
      }),
    );
  }
}

class UnhandledRejectionProvider extends NodeProcessDetectionProvider {
  readonly name = 'node-unhandled-rejection';
  readonly controllingOption = BugseeOption.DetectCrash;
  protected readonly event = 'unhandledRejection' as const;
  readonly #origins: Pick<AsyncOriginReporting, 'adoptPromise'> | undefined;

  constructor(
    proc: ProcessEvents,
    enrichFrames?: FrameEnricher,
    origins?: Pick<AsyncOriginReporting, 'adoptPromise'>,
  ) {
    super(proc, enrichFrames);
    this.#origins = origins;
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
    const calledAt = (crash?.exception.frames ?? []).filter((frame) => frame.origin === 'call');
    const where =
      calledAt.length === 0
        ? undefined
        : `Rejected at:\n${calledAt
            .slice(0, MAX_CALL_FRAMES)
            .map((frame) => `    ${frame.trace}`)
            .join('\n')}`;
    // A located rejection does not also claim "the code that rejected it cannot be named".
    const description = described.description ?? where ?? unlocatedRejectionLine(value);
    const label = rejectionLabel(thrown); // none for an Error: it carries its own stack
    this.handleReportingRequest(
      this.createErrorReport({
        mechanism: 'unhandledrejection',
        summary,
        description,
        ...(crash !== undefined ? { crash } : {}),
        ...(label !== undefined ? { labels: [label] } : {}),
      }),
    );
  }
}

/** Detect `uncaughtException` and report it as a crash. */
export function createUncaughtExceptionProvider(
  proc: ProcessEvents = process,
  enrichFrames?: FrameEnricher,
): DetectionProvider {
  return new UncaughtExceptionProvider(proc, enrichFrames);
}

/** Detect `unhandledRejection` and report it as an error. */
export function createUnhandledRejectionProvider(
  proc: ProcessEvents = process,
  enrichFrames?: FrameEnricher,
  origins?: Pick<AsyncOriginReporting, 'adoptPromise'>,
): DetectionProvider {
  return new UnhandledRejectionProvider(proc, enrichFrames, origins);
}
