import { encodeRequestForMarker, type ReportingRequest, type UploadResult } from '@bugsee/core';
import { JSONStringify } from '@bugsee/util';
import type { HostBridge } from './host-bridge';
import { ownOptions } from './own-options';
import { encode, entryMessage, reportMessage } from './protocol';

// The WebView report path. A `triggerPipeline` for the core Client:
// the Client routes EVERY report (uncaught error / unhandledrejection detection + explicit `logException`) here
// instead of assembling + uploading a bundle. By design, capture is NEVER gated — every incident ALWAYS streams up
// as a `crash` ENTRY so native's timeline has it (with the report metadata + stack). The report TRIGGER (telling
// native to OPEN a bug) is emitted ADDITIONALLY only when `reportTrigger` is on (default off; the gate is read
// dynamically so native can toggle it mid-session via the control channel). The bridge owns delivery, so report
// resolves `{ok:true}` (handed off to native). seq is shared with the capture store (one per-session sequence).

export interface WebViewReportPipelineOptions {
  /** The JS→native channel. */
  bridge: HostBridge;
  /** Whether the WebView may emit report triggers right now (read per report). */
  reportTriggerEnabled: () => boolean;
  /** Monotonic-sequence source, SHARED with the capture store. */
  seq: () => number;
  /** Wall-clock ms source. Default `Date.now`. */
  wallNow?: () => number;
  /** `performance.now()` source. Default the ambient `performance`. */
  now?: () => number;
  /** `performance.timeOrigin`. Default the ambient `performance`. */
  timeOrigin?: number;
  /** Redaction provenance: did a JS-side report handler (`before`) run before this crossed? Default no. */
  redacted?: () => boolean;
}

export interface WebViewReportPipeline {
  /** Stream an incident as a crash entry (always) + a report trigger (gated). Resolves once handed to native. */
  report(request: ReportingRequest): Promise<UploadResult>;
}

/** Build the WebView trigger pipeline (errors-as-entries-always + the gated report trigger). */
export function createWebViewReportPipeline(
  opts: WebViewReportPipelineOptions,
): WebViewReportPipeline {
  // A null-prototype copy: this object holds the host bridge, and a read of a member it lacks would walk into `Object.prototype`, whose page-planted getter would run with `this` = it, and with it
  // `bridge.post` (stamped with the capture nonce) (#859).
  const options = ownOptions(opts) as WebViewReportPipelineOptions;
  const { bridge, reportTriggerEnabled, seq } = options;
  const wallNow = options.wallNow ?? ((): number => Date.now());
  const now = options.now ?? ((): number => performance.now());
  const timeOrigin = options.timeOrigin ?? performance.timeOrigin;
  const redacted = options.redacted ?? ((): boolean => false);

  return {
    report(request: ReportingRequest): Promise<UploadResult> {
      const frame = {
        type: 'crash' as const,
        timestamp: wallNow(),
        mono: now(),
        timeOrigin,
        payload: JSONStringify({
          source: request.source,
          // bytes do not survive JSON as typed arrays: user attachments cross as base64
          report: encodeRequestForMarker(request).report,
        }),
        // Provenance: did a JS-side report handler run before this crossed? (native still re-applies).
        redacted: redacted(),
      };
      // Capture is never gated: the incident ALWAYS streams up as a timeline crash entry.
      bridge.post(encode(entryMessage({ ...frame, seq: seq() })));
      // The report TRIGGER (open a native bug) is emitted only when the gate is open.
      if (reportTriggerEnabled()) {
        bridge.post(encode(reportMessage({ ...frame, seq: seq() })));
      }
      return Promise.resolve({ ok: true });
    },
  };
}
