import {
  type Client,
  carryFloodNote,
  DetectionProviderBase,
  decodeRequestFromMarker,
  exemptFromFloodControl,
  FLOOD_CONTROLLED_MECHANISMS,
  type HarvestedDump,
  markUrlFiltered,
  nativeCrashKey,
  neutralizeRequest,
  type ReportingRequest,
  requestProblems,
  requestSkeleton,
  settleEmail,
  unassemblableProblems,
  withholdAttributes,
} from '@bugsee/core';
import { reportGuarded } from '@bugsee/util';
import type { DecodedReport } from './protocol';

// The main-side submit seam for renderer incidents.
//
// A DetectionProvider, which is the design's chosen option: it is the ONE public path that submits a
// ReportingRequest without re-filing it. The alternative — `client.logException` — would turn a renderer
// CRASH into a handled, programmatic error carrying a MAIN-side stack, destroying the attribution this whole
// feature exists to preserve.
//
// It detects nothing itself; it is a conduit. Registering it is what makes forwarded and synthesised incidents live: without it the
// receiver's `onReport` has nowhere to go, the renderer no longer uploads, and incidents are silently
// destroyed while the app is told they were delivered — strictly worse than the defect being fixed.
//
// Flood control (core `detected-report-limiter`) limits a detected error in the renderer that detected it (a drop there costs no IPC)
// AND again in main. A renderer's budgets start over on every reload (a new page is a new client), so a page that throws on load and is
// reloaded would otherwise reach the session at this provider's per-window budget (10 a minute) forever. A forwarded incident is
// therefore submitted UNMARKED: main's limiter bounds the session as a whole (per signature across every window, and the long-window
// cap), counts what it drops and notes it on the next detected report sent. A bug report and `logException` are exempt by kind. A
// renderer that is GONE is submitted exempt: a process crash with its claimed minidump, never an in-page flood (recovery would not
// report it again). This provider's per-window budget bounds what a hostile renderer FORWARDS before anything is decoded; a gone
// incident neither spends it nor is refused by it. The dump is claimed (deleted from the next launch's recovery) before this provider
// sees the incident, so a refusal here lost the crash AND its dump silently: a renderer that forwarded its budget of errors and then
// ran out of memory reported nothing. A process dies once; a crash loop (a window reloaded after each crash) sends one report per real
// crash. What this budget drops is told to main's flood control (`onDropped`): 1 for a detected error, plus the drops its note reported,
// which the renderer counted noted when it sent it; they are noted on the next detected report main sends, so they exist somewhere.

/** How many FORWARDED renderer incidents to accept per window per minute; beyond that they are dropped. */
const DEFAULT_RATE_LIMIT = 10;
const RATE_WINDOW_MS = 60_000;

export interface RendererIncidentProviderOptions {
  /** Max forwarded incidents accepted per window id per minute (a gone incident is never limited here). Default 10. */
  rateLimit?: number;
  /** Time source (injectable for tests). */
  now?: () => number;
  /** Internal-error sink. */
  onError?: (error: unknown) => void;
  /**
   * Told of each forwarded incident the per-window budget drops: `count` is 1 for a detected error (0 for a bug or `logException`
   * report) plus the drops its flood-control note reported; `reason` says why. Main wires it to its flood control.
   */
  onDropped?: (count: number, reason: string) => void;
}

/** A synthesised `render-process-gone` incident. */
export interface RendererGoneIncident {
  reason: string;
  exitCode?: number;
  windowId: number;
  dump?: HarvestedDump;
}

export class RendererIncidentProvider extends DetectionProviderBase {
  readonly name = 'electron-renderer-incident';

  #rateLimit: number;
  #now: () => number;
  #onError: (error: unknown) => void;
  #onDropped: (count: number, reason: string) => void;
  /** Per-window sliding-window timestamps, so one hostile or crash-looping renderer cannot flood. */
  #recent = new Map<number, number[]>();

  constructor(options: RendererIncidentProviderOptions = {}) {
    super();
    this.#rateLimit = options.rateLimit ?? DEFAULT_RATE_LIMIT;
    this.#now = options.now ?? ((): number => Date.now());
    // The application's sink, called from IPC and `render-process-gone` handlers: a throw or a rejection from it is contained.
    const onError = options.onError;
    this.#onError = (error: unknown): void => reportGuarded(onError, error);
    this.#onDropped = options.onDropped ?? ((): void => {});
  }

  protected onStart(_client: Client): void {
    // Nothing to hook: incidents arrive by IPC (submitForwarded) or from render-process-gone (submitGone).
  }

  protected override onStop(): void {
    this.#recent.clear();
  }

  /** True while this window is under its budget; records the acceptance. */
  #allow(windowId: number): boolean {
    const cutoff = this.#now() - RATE_WINDOW_MS;
    const times = (this.#recent.get(windowId) ?? []).filter((t) => t > cutoff);
    if (times.length >= this.#rateLimit) {
      this.#recent.set(windowId, times);
      return false;
    }
    times.push(this.#now());
    this.#recent.set(windowId, times);
    return true;
  }

  /**
   * Submit an incident forwarded by a renderer.
   *
   * The renderer's `source` is preserved verbatim — mechanism and type included — because that attribution is
   * the point. Renderer input is untrusted, so this is rate-limited per window and never throws outward.
   */
  submitForwarded(report: DecodedReport, windowId: number): void {
    try {
      if (!this.#allow(windowId)) {
        // Read from the undecoded incident: the budget exists so that nothing more is done for an incident over it.
        const detected =
          report.report.type !== 'bug' &&
          (FLOOD_CONTROLLED_MECHANISMS as readonly unknown[]).includes(report.source.mechanism);
        this.#onDropped(
          (detected ? 1 : 0) + (report.floodNoted ?? 0),
          `dropping incidents a renderer window forwards beyond ${this.#rateLimit} a minute`,
        );
        return;
      }
      // Renderer input is untrusted. `attachments` (report-level, written verbatim as zip members) is an
      // SDK-internal field no renderer has a reason to set, so it is dropped; user attachments arrive base64
      // encoded (JSON cannot carry bytes) and are decoded here, then bounded by the assembler as always.
      const { attachments: _internal, ...fromRenderer } = report.report;
      // No top-level id from the renderer: it is set below, from the checked report.
      const request = decodeRequestFromMarker(
        {
          source: report.source,
          report: { ...fromRenderer, electron_window_id: windowId },
        } as unknown as ReportingRequest,
        this.#onError,
      );
      // The protocol checks only that `source` and `report` are objects. A report assembly cannot build at all (no source type, no report)
      // is dropped here, told once, and the drops its note reported are owed again. Any other problem (a renderer `after` that set
      // `labels: 5`, a summary that is not a string) is NEVER a lost report, and nothing is put back (round 13): it is sent with what
      // fails the check left out or emptied, told once (core `neutralizeRequest`, the rule a broken `before` result follows).
      const unassemblable = unassemblableProblems(request);
      if (unassemblable.length > 0) {
        this.#onError(
          new Error(
            `Bugsee: dropped a report renderer window ${windowId} forwarded, which is not a request (${unassemblable.join('; ')})`,
          ),
        );
        this.#onDropped(
          report.floodNoted ?? 0,
          'dropping a forwarded report that is not a request',
        );
        return;
      }
      const problems = requestProblems(request);
      let whole = request;
      if (problems.length > 0) {
        whole = neutralizeRequest(request, requestSkeleton(request));
        this.#onError(
          new Error(
            `Bugsee: a report renderer window ${windowId} forwarded is not a whole request (${problems.join('; ')}): sent with what fails the check left out or emptied`,
          ),
        );
      }
      // `id` is what a handler reads (`ReportingRequest.id`, a string): the renderer report's own id, as `createReportingRequest` gives
      // every request, when it is one. It names nothing: the client keys every submission by its own key.
      const reportId: unknown = whole.report.id;
      const forwarded: ReportingRequest =
        typeof reportId === 'string' ? { ...whole, id: reportId } : whole;
      // The drops this report's note reports were counted noted in the renderer: should main drop the report, they stay owed here.
      // The renderer's filters settled the email (it may have REMOVED it): main fills in no user identifier. An older renderer's: it does.
      if (report.emailSettled === true) settleEmail(forwarded);
      // Likewise the attributes its handler REMOVED: main's global attributes of those names are not added back, the rest are.
      if (report.removedAttributes !== undefined)
        withholdAttributes(forwarded, report.removedAttributes);
      // The renderer's own client already applied its `ignoreExtensionErrors` (a renderer launched with it off must not have its report
      // dropped here by main's default); main's own `ignoreScriptUrls` rules still apply, like its `ignoreErrors`.
      markUrlFiltered(forwarded);
      this.handleReportingRequest(carryFloodNote(forwarded, report.floodNoted ?? 0));
    } catch (error) {
      this.#onError(error);
    }
  }

  /**
   * Submit an incident synthesised from `render-process-gone`.
   *
   * One that holds a Crashpad dump is keyed by the SAME `nc-` key a later native recovery of that dump derives (#731; core
   * `nativeCrashKey`, the one derivation), so the collector de-duplicates the two reports of one crash instead of filing two issues.
   * The key comes from the dump's NAME, so it does not depend on the claim having succeeded: when claiming throws, the dump stays
   * for recovery to report again, which is exactly when the shared key matters. Where no digest exists the report keeps its fresh
   * key. A report with no dump (none appeared in time) has no name to derive from and keeps its fresh key. The submit is synchronous
   * unless there is a dump to hash.
   */
  submitGone(incident: RendererGoneIncident): void | Promise<void> {
    if (incident.dump === undefined) {
      this.#submitGone(incident, undefined);
      return;
    }
    // `nativeCrashKey` never rejects (no digest answers `undefined`) and `#submitGone` contains its own failures.
    return nativeCrashKey(incident.dump.name).then((key) => this.#submitGone(incident, key));
  }

  #submitGone(incident: RendererGoneIncident, idempotencyKey: string | undefined): void {
    try {
      const request = this.createCrashReport({
        summary: `Renderer process gone: ${incident.reason}`,
        ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
      });
      const report = request.report as unknown as Record<string, unknown>;
      report.electron_window_id = incident.windowId;
      report.electron_gone_reason = incident.reason;
      if (incident.exitCode !== undefined) {
        report.electron_exit_code = incident.exitCode;
      }
      if (incident.dump !== undefined) {
        // The claimed minidump rides as a report attachment, the same shape the recovery path uses.
        report.attachments = [{ name: incident.dump.name, data: incident.dump.data }];
      }
      this.handleReportingRequest(exemptFromFloodControl(request));
    } catch (error) {
      this.#onError(error);
    }
  }
}
