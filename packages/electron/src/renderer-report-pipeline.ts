import {
  emailSettled,
  encodeRequestForMarker,
  floodNoteCount,
  type ReportingRequest,
  removedAttributes,
  type UploadResult,
} from '@bugsee/core';
import { encodeReport } from './protocol';

// The renderer report path: a
// `triggerPipeline` for the core Client: the Client routes EVERY report — detected uncaught error /
// unhandledrejection, and explicit `logException` — here instead of assembling a bundle and uploading it.
//
// WHY. A renderer's capture store is the STREAMING store: entries go UP to main over IPC and the local store
// holds nothing. So a renderer that assembled locally produced a bundle whose `stream()` yielded nothing,
// uploaded under the renderer client's OWN session id, while the main session — which holds every one of that
// renderer's entries — recorded no incident at all. Two sessions: one with an issue and no data, one with the
// data and no issue, at exactly the moment that matters.
//
// Main owns delivery from here: it submits the incident against its own session, and assembles the bundle
// from the store that actually has the capture.
//
// Modelled on `@bugsee/webview`'s `webview-report-pipeline.ts`, with one deliberate difference: WebView always
// ALSO streams a timeline `crash` entry, because native is the bundler and wants the marker. Here
// main is the bundler and the forwarded report already carries `report.crash`, so streaming a second copy as
// a capture entry would put an array-shaped duplicate `crash.json` in the bundle.

export interface ElectronRendererReportPipelineOptions {
  /** Post a wire string to the main process (the renderer→main bridge). */
  post: (raw: string) => void;
  /**
   * Whether the bridge is usable — i.e. the preload exposed it and the handshake completed. When it is not,
   * the incident is HELD until `flush()`; if that never happens it resolves `{ ok: false }` (and `onError`
   * fires) rather than claiming success for something nothing received (honest failure semantics).
   */
  canDeliver: () => boolean;
  /** Wall-clock ms source. Default `Date.now`. */
  wallNow?: () => number;
  /** Internal-error sink; a post failure must never propagate into the host app's error handling. */
  onError?: (error: unknown) => void;
  /**
   * How long, counted from the FIRST incident held before the handshake, the held incidents wait for it. Default 10 000 ms. On expiry the queued
   * incidents resolve `{ ok: false }` and `onError` is told the handshake never came (typically the preload
   * bridge is missing: `@bugsee/electron/preload` was not loaded, or failed to load in a sandboxed window).
   */
  handshakeTimeoutMs?: number;
  /** Most incidents held before the handshake; later ones resolve `{ ok: false }` at once. Default 10 (main's per-window incident rate limit). */
  maxQueued?: number;
  /** Timer seams (tests). Default `globalThis.setTimeout` / `clearTimeout`. */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export interface ElectronRendererReportPipeline {
  /** Forward an incident to main. Resolves once handed to the bridge — main owns delivery. */
  report(request: ReportingRequest): Promise<UploadResult>;
  /**
   * Would an incident submitted NOW be delivered or held, rather than fail as over the hold (`maxQueued`)? Core's detection sink asks it
   * before it commits a detected report flood control limits: one it would refuse is not committed, but counted as a drop and noted on the
   * next detected report sent (core `TriggerPipeline.accepts`).
   */
  accepts(): boolean;
  /** Deliver every incident held while the handshake was pending. Call once `canDeliver()` turns true. */
  flush(): void;
  /** Fail every held incident at once (`{ ok: false }`, no error): the owning client stopped, nothing will deliver. */
  abandon(): void;
}

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_QUEUED = 10; // main's per-window incident rate limit: holding more would be reported delivered, then dropped

/** Build the renderer trigger pipeline: forward incidents UP, never upload locally. */
export function createElectronRendererReportPipeline(
  options: ElectronRendererReportPipelineOptions,
): ElectronRendererReportPipeline {
  const wallNow = options.wallNow ?? ((): number => Date.now());
  const timeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
  const maxQueued = options.maxQueued ?? DEFAULT_MAX_QUEUED;
  const setTimer = options.setTimer ?? ((fn, ms): unknown => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((h): void => clearTimeout(h as never));
  // Incidents reported before the handshake: held (not dropped) so an early `logException` still reaches main.
  let queue: Array<{ request: ReportingRequest; resolve: (r: UploadResult) => void }> = [];
  let timer: unknown;
  let abandoned = false; // abandon() was called: an incident still waiting for the handshake fails at once
  let abandonedEpoch = 0; // bumped by abandon(): a flush already running must stop posting

  // A throwing host `onError` must never strand held incidents or abort a flush.
  const notify = (error: unknown): void => {
    try {
      options.onError?.(error);
    } catch {
      // swallowed: the sink is the host's, and a failure there is not ours to propagate
    }
  };

  const send = (request: ReportingRequest): UploadResult => {
    try {
      // `source` carries the mechanism (uncaught / unhandledrejection / programmatic), which main preserves
      // — that attribution is the whole point, and re-filing through `logException` on the main side would
      // destroy it.
      // Binary user attachments do not survive JSON as typed arrays, so they cross as base64 (main decodes). The flood-control note's
      // count goes along: this renderer counted those drops noted, and main may still drop the report (its limiter bounds the session).
      const wire = encodeRequestForMarker(request);
      options.post(
        encodeReport(
          request.source,
          wire.report,
          wallNow(),
          floodNoteCount(request),
          // Only when this renderer's filters DECIDED the email (it had a user of its own, or its `before` set/changed/removed it, #335):
          // main then fills in none. A renderer that had no user and left it alone says nothing, and main fills in its own identifier.
          emailSettled(request),
          // The global attributes this renderer's handler removed, or the encoding dropped (judged on what is sent): main does not add its own of those names back (the rest it adds).
          removedAttributes(request, wire),
        ),
      );
    } catch (error) {
      notify(error);
      return { ok: false };
    }
    return { ok: true };
  };

  return {
    accepts: () => options.canDeliver() || queue.length < maxQueued,
    report(request: ReportingRequest): Promise<UploadResult> {
      if (options.canDeliver()) {
        return Promise.resolve(send(request));
      }
      if (abandoned) {
        // The client stopped (the core may only now hand over a logged report it held for one task): nothing will complete the handshake.
        return Promise.resolve({ ok: false });
      }
      if (queue.length >= maxQueued) {
        notify(
          new Error(
            `Bugsee Electron renderer: incident dropped: more than ${maxQueued} incidents reported before the session handshake.`,
          ),
        );
        return Promise.resolve({ ok: false });
      }
      return new Promise<UploadResult>((resolve) => {
        queue.push({ request, resolve });
        timer ??= setTimer(() => {
          timer = undefined;
          const expired = queue;
          queue = [];
          for (const item of expired) {
            item.resolve({ ok: false });
          }
          notify(
            new Error(
              `Bugsee Electron renderer: no session handshake from the main process within ${timeoutMs} ms; ` +
                `${expired.length} incident(s) not delivered. ` +
                'Is @bugsee/electron/preload loaded in this window (a sandboxed preload must be bundled), ' +
                'and is launchMain running?',
            ),
          );
        }, timeoutMs);
      });
    },
    abandon(): void {
      abandoned = true;
      abandonedEpoch++;
      if (timer !== undefined) {
        clearTimer(timer);
        timer = undefined;
      }
      const held = queue;
      queue = [];
      for (const item of held) {
        item.resolve({ ok: false });
      }
    },
    flush(): void {
      if (timer !== undefined) {
        clearTimer(timer);
        timer = undefined;
      }
      const held = queue;
      queue = [];
      const epoch = abandonedEpoch;
      for (const item of held) {
        // A host `onError` invoked mid-flush may stop the client (-> abandon()): the rest must not be posted.
        item.resolve(epoch === abandonedEpoch ? send(item.request) : { ok: false });
      }
    },
  };
}
