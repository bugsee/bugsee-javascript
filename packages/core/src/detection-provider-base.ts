import type { Mechanism } from '@bugsee/protocol';
import type { Client, DetectionProvider, DetectionReportSink } from './contracts';
import {
  createReportingRequest,
  type ReportingRequest,
  type ReportingRequestInit,
} from './reporting';

/** Crash/error report init: report fields plus the capture mechanism (defaulted per helper). */
type ReportInit = Omit<ReportingRequestInit, 'source'> & { mechanism?: Mechanism };

// Base class for detection providers (Android BugseeDetectionProviderBase parity). Concrete
// detectors extend this, install their hooks in onStart(), and on detection call
// `this.handleReportingRequest(this.createCrashReport(...))` — the base routes the request to the
// report sink wired by the coordinator at start() (the proper target). Mirrors Android's base, where
// handleReportingRequest forwards to the injected BugseeDetectionDataHandler.

export abstract class DetectionProviderBase implements DetectionProvider {
  abstract readonly name: string;
  // `controllingOption` is optional on DetectionProvider; subclasses declare it when they gate on
  // a launch option (no base field, so subclasses needn't write `override`).

  #report: DetectionReportSink | null = null;

  /** Wired by the detection coordinator: stores the report sink and starts the subclass's hooks. */
  start(client: Client, report: DetectionReportSink): void {
    this.#report = report;
    this.onStart(client);
  }

  /** Stops the subclass's hooks and detaches the report sink. */
  stop(): void {
    this.onStop();
    this.#report = null;
  }

  /** Subclasses install their detection hooks here. */
  protected abstract onStart(client: Client): void;

  /** Subclasses release their detection hooks here (optional). */
  protected onStop(): void {}

  /**
   * Route a reporting request to the wired sink; a no-op before start() or after stop(). `false` only when the sink answered the literal
   * `false` (the client dropped it: flood control, or a full report queue), so the same failure may be reported again later; `true`
   * otherwise (taken, filtered out, or no sink). A thenable answer is taken: the verdict is synchronous.
   */
  protected handleReportingRequest(request: ReportingRequest): boolean {
    return this.#report?.(request) !== false;
  }

  /** Build a crash report (trigger `crash`); mechanism defaults to 'uncaught'. */
  protected createCrashReport(init: ReportInit = {}): ReportingRequest {
    const { mechanism = 'uncaught', ...rest } = init;
    return createReportingRequest({ ...rest, source: { type: 'crash', mechanism } });
  }

  /** Build an error report (trigger `error`); mechanism defaults to 'programmatic'. */
  protected createErrorReport(init: ReportInit = {}): ReportingRequest {
    const { mechanism = 'programmatic', ...rest } = init;
    return createReportingRequest({ ...rest, source: { type: 'error', mechanism } });
  }
}
