import process from 'node:process';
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

abstract class NodeProcessDetectionProvider extends DetectionProviderBase {
  protected abstract readonly event: 'uncaughtException' | 'unhandledRejection';
  protected readonly enrichFrames: FrameEnricher | undefined;
  readonly #proc: ProcessEvents;
  // Marked as Bugsee-owned so the process policy can tell OUR listeners from the host's — the SDK installs
  // more than one listener per event, so a raw count cannot answer "does the host handle this too?".
  readonly #handler = markOwnHandler((value: unknown): void => {
    // Never throw out of a process listener: a throw inside `uncaughtException` is itself fatal, and our detection is best-effort.
    neverThrow(() => this.onDetected(value));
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

  protected abstract onDetected(value: unknown): void;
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

  protected onDetected(thrown: unknown): void {
    const value = plainRejectionValue(thrown);
    const described = describeError(value);
    const { summary } = described;
    // Nothing located it: say what it was, and label the structure of the reason (searchable; no built-in list of noisy sources).
    const description = described.description ?? unlocatedRejectionLine(value);
    const label = rejectionLabel(thrown); // none for an Error: it carries its own stack
    const crash = crashOf(value, this.enrichFrames);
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
): DetectionProvider {
  return new UnhandledRejectionProvider(proc, enrichFrames);
}
