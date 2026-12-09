import { isBundleBody } from './bundle-body';
import { BugseeError } from './errors';
import type { ReportingRequest } from './reporting';
import type { Bundle, UploadPipeline, UploadResult } from './transport';

// Trigger orchestration (trigger path / atomicity). Report assembly is serialized: while
// one bundle is being assembled+enqueued, further requests queue. This is the `alreadyAssembling`
// guard — concurrent captures during assembly land in the NEXT bundle because each assembly snapshots
// fresh.
//
// The QUEUE BOUND used to default to 2, which meant a server failing twenty requests at once
// assembled one report, queued two, and silently dropped the other seventeen — they never became
// bundles, so they never reached the durable store and were not recoverable at the next launch
// either. Those incidents simply never existed. It is now 100, the budget of the Client's capture-storm
// limiter (100 per 60s), which guards `logException` before anything reaches here. DETECTED reports are
// not under that limiter: flood control (detected-report-limiter.ts) bounds them, per signature and with a
// long-window cap that can admit more than fit here at once. So the detection sink asks `accepts()` BEFORE
// it commits a report flood control LIMITS: one the full queue would refuse is never committed (no budget
// spent, no marker written) and is counted as a drop of its own kind, noted on the next detected report
// sent. Every other report (exempt from flood control, or with flood control off) is submitted as before:
// its recovery marker is written first and an overflow here keeps it for the next launch. A report
// `logException` submits learns of a refusal from its result. An explicit `upload()` (a bug report a
// person asked for) is not rate-limited.
//
// The assembly step (drain the CaptureExporter → build request.json + manifest → serialize → zip →
// Bundle) is injected, since it depends on environment/options owned by the Client.

/** Matches the Client's default capture rate limit (rate-limiter.ts), which is the real storm guard. */
const DEFAULT_MAX_QUEUE_DEPTH = 100;

export interface TriggerPipelineOptions {
  /** Assemble a bundle for a reporting request (drains the CaptureExporter, builds request/files/zip). */
  assemble: (request: ReportingRequest) => Bundle | Promise<Bundle>;
  uploadPipeline: UploadPipeline;
  /**
   * Max requests queued behind the in-flight assembly before further ones are refused. Default 100 —
   * the Client's capture rate-limit budget, so this bound never discards a report the rate limiter
   * already admitted.
   */
  maxQueueDepth?: number;
}

export interface TriggerPipeline {
  /** Assemble and upload a bundle for `request`; serialized behind any in-flight assembly. */
  report(request: ReportingRequest): Promise<UploadResult>;
  /**
   * Would `report` take a request submitted NOW (in this turn), rather than refuse it as a queue overflow? Optional: a pipeline without
   * it (an injected one: an Electron renderer, a WebView) is taken to accept everything.
   */
  accepts?(): boolean;
}

export function createTriggerPipeline(options: TriggerPipelineOptions): TriggerPipeline {
  const { assemble, uploadPipeline } = options;
  const maxQueueDepth = options.maxQueueDepth ?? DEFAULT_MAX_QUEUE_DEPTH;

  let assembling = false;
  const queue: Array<{ request: ReportingRequest; resolve: (result: UploadResult) => void }> = [];

  const assembleAndEnqueue = async (request: ReportingRequest): Promise<UploadResult> => {
    let bundle: Bundle | undefined;
    try {
      bundle = await assemble(request);
      return await uploadPipeline.enqueue(bundle);
    } catch (err) {
      // An upload pipeline resolves (it owns and disposes the body from `enqueue` on), so reaching here with a bundle means
      // it threw instead: nothing else will release a file/Blob-backed body.
      if (bundle !== undefined && isBundleBody(bundle.body)) {
        try {
          void Promise.resolve(bundle.body.dispose()).catch(() => {});
        } catch {
          // releasing must never change the outcome
        }
      }
      return {
        ok: false,
        error:
          err instanceof BugseeError
            ? err
            : new BugseeError('bundle assembly failed', 0, { cause: err }),
      };
    }
  };

  const drain = async (
    request: ReportingRequest,
    resolve: (result: UploadResult) => void,
  ): Promise<void> => {
    resolve(await assembleAndEnqueue(request));
    const next = queue.shift();
    if (next === undefined) {
      assembling = false;
    } else {
      void drain(next.request, next.resolve);
    }
  };

  return {
    accepts: () => !assembling || queue.length < maxQueueDepth,
    report(request: ReportingRequest): Promise<UploadResult> {
      return new Promise<UploadResult>((resolve) => {
        if (assembling) {
          if (queue.length >= maxQueueDepth) {
            resolve({ ok: false, error: new BugseeError('report queue overflow', 0) });
            return;
          }
          queue.push({ request, resolve });
          return;
        }
        assembling = true;
        void drain(request, resolve);
      });
    },
  };
}
