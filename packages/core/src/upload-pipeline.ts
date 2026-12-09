import { computeBackoff, isThenable, sha256Hex } from '@bugsee/util';
import { asBody, type BundleBody, isBundleBody } from './bundle-body';
import { BugseeError } from './errors';
import {
  type BugseeApi,
  type Bundle,
  type BundleUploader,
  classifyServerErrorCode,
  type DropReason,
  type IssueCreateResult,
  type OutcomeCategory,
  type PutBundleOptions,
  type PutResult,
  type UploadHint,
  type UploadPipeline,
  type UploadResult,
} from './transport';

// UploadPipeline orchestrator. Per bundle it runs the 3-call operation
// (ensureSession → createIssue → signed PUT), recovers a 403 via renewUpload, retries retryable
// failures with exponential backoff, invalidates the session before retrying an api rejection (so a
// stale 401 token is re-acquired — we can't see the status through an opaque rejection), bounds
// concurrency with a promise buffer (backpressure drops the latest with outcome `queue_overflow`),
// and reports success/drop outcomes per category.

export type PipelineOutcome =
  | { kind: 'success'; category: OutcomeCategory }
  | { kind: 'drop'; category: OutcomeCategory; reason: DropReason };

export interface UploadPipelineOptions {
  api: BugseeApi;
  uploader: BundleUploader;
  /** Max CONCURRENT in-flight operations. Default 4. Bundles beyond it WAIT for a slot rather
   *  than being refused — it is a concurrency limit, not an admission limit. */
  bufferSize?: number;
  /** Hard cap on bundles waiting for a slot before one is refused. Default 200. */
  maxWaiting?: number;
  /** Retry attempts for retryable failures (max 3). Default 3. */
  maxRetries?: number;
  /** Hex SHA-256 of the body for the PUT checksum. Default util.sha256Hex. Best-effort: a rejection
   *  uploads the bundle without a checksum rather than failing it. */
  sha256?: (body: Uint8Array) => Promise<string>;
  /**
   * The same digest for a body that is NOT held in memory (a temp file), read as a stream and hashed incrementally so it is
   * never pulled into the heap for it. Absent: such a body is uploaded without a checksum (nothing sends it today).
   */
  sha256Stream?: (chunks: AsyncIterable<Uint8Array>) => Promise<string>;
  /** Delay primitive (injected for tests). Default: a timer from {@link timers}, which `suspend()` can CLEAR. An
   *  injected `sleep` cannot be cleared, only woken early: its own timer is the injector's to manage. */
  sleep?: (ms: number) => Promise<void>;
  /** The timers behind the default delay and the `flush(timeout)` deadline. Default the global ones. */
  timers?: UploadPipelineTimers;
  /** Backoff delay for retry `attempt` (1-based). Default util.computeBackoff. */
  computeDelay?: (attempt: number) => number;
  /** Outcome accounting sink. */
  onOutcome?: (outcome: PipelineOutcome) => void;
}

/** A one-shot timer pair: the seam behind the pipeline's back-off and flush deadline. */
export interface UploadPipelineTimers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

// Read at call time, not bound at import, so a host (or a test) that swaps the global timers is honoured. Whether a timer
// holds the process is decided by `createHeldTimers` below (#327 + round 24/25): a retry back-off is CLEARED by stop()
// (`suspend`), and between those it holds the process only while someone awaits delivery or the bundle exists only here.
const globalTimers: UploadPipelineTimers = {
  setTimeout: (callback, ms) =>
    (globalThis as unknown as { setTimeout(cb: () => void, ms: number): unknown }).setTimeout(
      callback,
      ms,
    ),
  clearTimeout: (handle) =>
    (globalThis as unknown as { clearTimeout(handle: unknown): void }).clearTimeout(handle),
};

/** The error a bundle still waiting for a slot settles with when `suspend()` ends it before it was attempted. */
const suspendedError = (): BugseeError =>
  new BugseeError('upload suspended before it was attempted (the client was stopped)', 0);

/** A runtime timer handle: node and Bun can (un)ref it, a browser's number cannot. */
type TimerHandle = { ref?: () => unknown; unref?: () => unknown } | number;

/**
 * The pipeline's timers (retry back-offs and the flush deadline), made hold-aware. Round 24: a ref'd back-off kept a process the
 * host had survived alive for every back-off against an unreachable endpoint (~70 s; uninstrumented it exits at once). A timer now
 * holds the process only while a {@link UploadPipeline.hold} is taken (the client takes one for as long as a `flush()` / `stop()`
 * caller awaits its answer, or the application's own report promise is unsettled); otherwise it is unref'd and the process exits as
 * it would have, the durable queue keeping the bundle for the next launch. Round 25: that last part is true only of a bundle the
 * durable queue has persisted, so every upload of a bundle that exists only in memory takes a hold itself until it settles (see
 * `holdUnlessPersisted`). Independently, `suspend()` (#327, stop gave up) CLEARS the back-off timers, which also drops them here.
 */
function createHeldTimers(timers: UploadPipelineTimers): {
  timers: UploadPipelineTimers;
  /** Hold every timer, pending and future, until the returned release is called (once; holds are counted across callers). */
  hold: () => () => void;
} {
  const pending = new Set<unknown>();
  let holders = 0;
  const apply = (handle: unknown): void => {
    const timer = handle as Exclude<TimerHandle, number> | undefined; // a browser number has neither method: both calls are no-ops
    if (holders > 0) timer?.ref?.();
    else timer?.unref?.();
  };
  return {
    timers: {
      setTimeout: (callback, ms) => {
        const handle = timers.setTimeout(() => {
          pending.delete(handle);
          callback();
        }, ms);
        pending.add(handle);
        apply(handle);
        return handle;
      },
      clearTimeout: (handle) => {
        pending.delete(handle);
        timers.clearTimeout(handle);
      },
    },
    // Every hold and release re-applies to every pending timer (ref / unref are idempotent): no "first / last holder" test whose
    // boundary a mutant could move without an observable change.
    hold: () => {
      holders += 1;
      pending.forEach(apply);
      let released = false;
      return () => {
        if (released) return; // spent: a second call must not end another holder's hold
        released = true;
        holders -= 1;
        pending.forEach(apply);
      };
    },
  };
}

/**
 * The code on the error returned when a bundle is refused for CAPACITY rather than rejected.
 *
 * The distinction matters to the durable layer: a bundle refused because the pipeline was momentarily
 * full is worth handing back the moment a slot frees, while one that failed against a 5xx or an
 * offline network is not — that is what the next launch is for. Without a way to tell them apart, the
 * choice is between losing a burst until restart and retrying a dead upload in a hot loop.
 */
export const QUEUE_OVERFLOW_CODE = 1001;

export function createUploadPipeline(options: UploadPipelineOptions): UploadPipeline {
  const { api, uploader, onOutcome } = options;
  const bufferSize = options.bufferSize ?? 4;
  // A hard backstop on memory, well above the rate limiter's 100-per-60s admission budget, so it is
  // reached only if something upstream stops honouring that.
  const maxWaiting = options.maxWaiting ?? 200;
  const waiting: Array<{
    bundle: Bundle;
    category: OutcomeCategory;
    /** The hold it took while waiting ({@link holdUnlessPersisted}); its attempt keeps it, or `suspend()` releases it. */
    release: () => void;
    resolve: (result: UploadResult | Promise<UploadResult>) => void;
  }> = [];
  const maxRetries = options.maxRetries ?? 3;
  const sha256 = options.sha256 ?? sha256Hex;
  // #327's clearable timers, made hold-aware (round 24/25): see `createHeldTimers`.
  const held = createHeldTimers(options.timers ?? globalTimers);
  const timers = held.timers;
  const computeDelay = options.computeDelay ?? computeBackoff;

  const inFlight = new Set<Promise<UploadResult>>();

  /** A delay and the means to cancel its timer (a no-op for an injected `sleep`, which owns its own). */
  const delay = (ms: number): { elapsed: Promise<void>; cancel: () => void } => {
    if (options.sleep !== undefined) {
      return { elapsed: options.sleep(ms), cancel: () => {} };
    }
    let handle: unknown;
    const elapsed = new Promise<void>((resolve) => {
      handle = timers.setTimeout(resolve, ms);
    });
    return { elapsed, cancel: () => timers.clearTimeout(handle) };
  };

  // Set by suspend() (stop gave up), cleared by resume() (a re-launch). While set nothing retries: every attempt is
  // the last one — including one for a report that was still assembling when stop gave up and is enqueued later.
  let suspended = false;
  // The wake-up of every back-off still sleeping; suspend() runs them all (clearing each timer).
  const sleepers = new Set<() => void>();

  /** A retry back-off that `suspend()` can end early — clearing its timer, so nothing is left holding the loop. */
  const backoff = (ms: number): Promise<void> =>
    new Promise<void>((resolve) => {
      const { elapsed, cancel } = delay(ms);
      const wake = (): void => {
        sleepers.delete(wake);
        cancel();
        resolve();
      };
      sleepers.add(wake);
      const elapsedOnItsOwn = (): void => {
        sleepers.delete(wake); // nothing left for suspend() to clear
        resolve();
      };
      // A rejecting delay (an injected `sleep`) ends the back-off too, rather than hanging the operation.
      void elapsed.then(elapsedOnItsOwn, elapsedOnItsOwn);
    });

  const fail = (
    error: BugseeError,
    category: OutcomeCategory,
    reason: DropReason = 'upload_failed',
    permanent = false,
  ): UploadResult => {
    onOutcome?.({ kind: 'drop', category, reason });
    // `permanent` is what lets the DURABLE queue tell "the network was down" from "the collector refused
    // this payload". Without it both arrive as {ok:false} and a refused bundle is retried at
    // every launch, forever.
    return permanent ? { ok: false, error, permanent } : { ok: false, error };
  };

  /**
   * Is this control-plane failure FINAL, and if so how?
   *
   * The control plane has two numeric namespaces that look alike and mean nothing to each other: the
   * HTTP status, and the collector's own `error.code` from a `{ ok: false, error }` envelope — which
   * arrives with HTTP **200**, so the status never reveals it. Only the collector's code is a verdict
   * about the PAYLOAD; a status is a verdict about the request that carried it.
   *
   * So classification here reads the collector code and nothing else (Android's own rule for the session
   * obtain: `BugseeCommunicationManager.sessionObtainFailureResponse:770-792` switches on the server
   * error code, and throws — i.e. retries — for "no internet, server-too-busy, unknown"):
   *
   *   permanent  → the payload can never be accepted. Fail without retrying, and mark the result
   *                `permanent` so the durable queue frees the bundle instead of re-uploading it at every
   *                launch for the life of the installation.
   *   kill_sdk   → the same, PLUS `fatal`, which trips the client's kill state. This is the ONLY thing
   *                that may disable the SDK — Android blacklists an app token here and nowhere else.
   *   otherwise  → `null`: invalidate the session and retry. Transient, auth-expired, an unrecognised
   *                code, and every HTTP status alike. This is the fail-safe direction, and it is what
   *                replaces the old rule that read a 401 or 403 as "the app token is invalid" and
   *                disabled the SDK for the rest of the process.
   */
  const finalControlPlaneFailure = (err: unknown): BugseeError | null => {
    if (!(err instanceof BugseeError) || err.serverCode === undefined) {
      return null;
    }
    const category = classifyServerErrorCode(err.serverCode);
    if (category !== 'permanent' && category !== 'kill_sdk') {
      return null;
    }
    return new BugseeError(err.message, err.code, {
      permanent: true,
      cause: err,
      serverCode: err.serverCode,
      ...(category === 'kill_sdk' ? { fatal: true } : {}),
    });
  };

  // Phase 1: ensure session + create the issue, retried as a unit (invalidate before each retry).
  // EXCEPTION: a collector code the classifier calls final (see above) is not retried at all.
  const createIssue = async (bundle: Bundle): Promise<IssueCreateResult> => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await api.ensureSession(bundle.request.environment);
        return await api.createIssue(bundle.request);
      } catch (err) {
        const final = finalControlPlaneFailure(err);
        if (final !== null) {
          throw final; // retrying cannot change the collector's mind about this payload
        }
        api.invalidateSession();
        const giveUp = (): BugseeError =>
          err instanceof BugseeError
            ? err
            : new BugseeError('session/issue failed', 0, { cause: err });
        // Out of budget — or suspended (stop gave up): checked before the back-off AND once it wakes, because
        // suspend() can land while this attempt is on the wire or while it sleeps.
        if (attempt >= maxRetries || suspended) {
          throw giveUp();
        }
        await backoff(computeDelay(attempt + 1));
        if (suspended) {
          throw giveUp();
        }
      }
    }
  };

  /**
   * The body's hex SHA-256, or `undefined` when this runtime cannot produce one.
   *
   * Best-effort on purpose: nothing sends the checksum today (bundle-uploader.ts omits the header the
   * collector does not sign), so it must never decide whether an incident uploads. When it failed the
   * upload, a runtime without WebCrypto (an insecure browser context) could never deliver a bundle, and
   * the durable queue re-ran the operation at every launch — each run leaving another empty issue.
   */
  const checksumOf = async (body: Uint8Array): Promise<string | undefined> => {
    try {
      return await sha256(body);
    } catch {
      return undefined;
    }
  };

  /** The pipeline owns a body once it is handed over: release it when the upload is over, whatever the outcome. */
  const disposeBody = (bundle: Bundle): void => {
    if (!isBundleBody(bundle.body)) {
      return;
    }
    try {
      void Promise.resolve(bundle.body.dispose()).catch(() => {});
    } catch {
      // A body that cannot be released must never change the upload's result.
    }
  };

  /** The digest of a body that is not in memory, hashed from its stream; `undefined` without a stream hasher or on failure. */
  const streamChecksumOf = async (body: BundleBody): Promise<string | undefined> => {
    try {
      return await options.sha256Stream?.(body.stream());
    } catch {
      return undefined; // best-effort, like the one-shot digest
    }
  };

  const runOperation = async (bundle: Bundle, category: OutcomeCategory): Promise<UploadResult> => {
    // BEFORE the issue: creating it is what leaves a record on the collector, so local work runs first —
    // and iOS carries `bundle_sha256` in the issue-create body itself, which needs the digest by then.
    // A body whose content can go missing (a temp file) is checked BEFORE the issue is created: an unreadable one is an
    // ordinary retryable upload failure, not a throw out of the pipeline and not an empty issue left on the collector.
    const body = asBody(bundle.body);
    try {
      await body.ready?.();
    } catch (err) {
      return fail(
        err instanceof BugseeError
          ? err
          : new BugseeError('bundle body could not be read', 0, { cause: err }),
        category,
        'upload_failed',
      );
    }
    // Hashed only when the body is already in memory: a file/Blob body is never pulled into memory for a digest nothing sends.
    const held = body.peek();
    const checksumSha256 =
      held !== undefined ? await checksumOf(held) : await streamChecksumOf(body);

    let issue: IssueCreateResult;
    try {
      issue = await createIssue(bundle);
    } catch (err) {
      const error = err as BugseeError;
      // A control-plane verdict the collector will repeat forever is `permanent` for exactly the same
      // reason a refused PUT is: keeping the bundle means re-sending it at every launch for good.
      return fail(error, category, 'upload_failed', error.permanent === true);
    }

    const putOptions: PutBundleOptions = {
      contentLength: body.size,
      fileName: bundle.fileName,
      ...(checksumSha256 !== undefined ? { checksumSha256 } : {}),
    };
    let endpoint = issue.endpoint;
    let lastStatus = 0;
    let lastCause: unknown;
    let renewed = false;
    let nonRetryable = false;

    // Phase 2: signed PUT, bounded by maxRetries; 403 → renew (once), retryable → backoff.
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      if (attempt > 0) {
        // Suspended (stop gave up) while the last attempt was on the wire, or while this back-off slept: stop
        // here, a retryable failure the durable queue carries to the next launch.
        if (suspended) {
          break;
        }
        await backoff(computeDelay(attempt));
        if (suspended) {
          break;
        }
      }
      let put: PutResult;
      try {
        put = await uploader.putBundle(endpoint, bundle.body, putOptions);
      } catch (err) {
        return fail(
          err instanceof BugseeError
            ? err
            : new BugseeError('bundle upload threw', 0, { cause: err }),
          category,
        );
      }
      if (put.ok) {
        onOutcome?.({ kind: 'success', category });
        return { ok: true, issueId: issue.issueId, recordingId: issue.recordingId };
      }
      lastStatus = put.status;
      lastCause = put.cause;
      if (put.status === 403 && suspended) {
        break; // no renewal whose url nothing will use: a retryable failure, the durable copy stays
      }
      if (put.status === 403) {
        // 403 (signed PUT): renew the signed url once; a second 403 gives up `renew_failed`.
        if (renewed) {
          return fail(new BugseeError('signed url renew failed', 403), category, 'renew_failed');
        }
        try {
          endpoint = (await api.renewUpload(bundle.request, issue.issueId, issue.recordingId))
            .endpoint;
        } catch (err) {
          return fail(
            err instanceof BugseeError ? err : new BugseeError('renew failed', 403, { cause: err }),
            category,
            'renew_failed',
          );
        }
        renewed = true;
        continue;
      }
      if (!put.retryable) {
        nonRetryable = true;
        break;
      }
    }
    return fail(
      new BugseeError(
        `bundle upload failed (status ${lastStatus})`,
        lastStatus,
        // The transport's own error, when there was one — `status 0` on its own says only that the
        // request never completed, which is the same answer for every network-level failure.
        lastCause !== undefined ? { cause: lastCause } : undefined,
      ),
      category,
      'upload_failed',
      // Only a NON-RETRYABLE status is permanent. Exhausting the retry budget against 5xx/network errors
      // is not: those are exactly the bundles the durable queue exists to carry to the next launch.
      nonRetryable,
    );
  };

  /**
   * Round 25: hold the waits for an upload whose bundle exists ONLY in this process — no durable queue, or its write failed — until the
   * returned release (called when the upload settles), or until a pending durable write answers `true`. Round 24 let every back-off
   * go, which was right only for a persisted bundle (the next launch redelivers it): a report the host survived, with no durable copy,
   * was lost when its first attempt failed and the process then ended on its own, where it used to be delivered a back-off later.
   */
  const holdUnlessPersisted = (persisted: UploadHint['persisted']): (() => void) => {
    if (persisted === true) {
      return () => {};
    }
    const release = held.hold();
    if (isThenable(persisted)) {
      // a write that answers false or fails leaves the bundle memory-only: held until the upload settles
      Promise.resolve(persisted).then(
        (ok) => {
          if (ok === true) release();
        },
        () => {},
      );
    }
    return release;
  };

  /** Begin an upload, holding a concurrency slot until it settles, then release the slot to whoever
   *  is waiting. */
  const start = (
    bundle: Bundle,
    category: OutcomeCategory,
    release: () => void,
  ): Promise<UploadResult> => {
    const operation = runOperation(bundle, category).finally(() => {
      release();
      disposeBody(bundle);
    });
    inFlight.add(operation);
    void operation.finally(() => {
      inFlight.delete(operation);
      const next = waiting.shift();
      if (next !== undefined) {
        next.resolve(start(next.bundle, next.category, next.release));
      }
    });
    return operation;
  };

  return {
    enqueue(bundle: Bundle, hint?: UploadHint): Promise<UploadResult> {
      const category = hint?.category ?? 'issue';
      if (inFlight.size >= bufferSize) {
        if (waiting.length >= maxWaiting) {
          onOutcome?.({ kind: 'drop', category, reason: 'queue_overflow' });
          disposeBody(bundle);
          return Promise.resolve({
            ok: false,
            error: new BugseeError('upload queue overflow', QUEUE_OVERFLOW_CODE),
          });
        }
        // WAIT for a slot rather than refusing. Refusing meant a burst of incidents past `bufferSize`
        // was answered "queue overflow" and, in-process, never retried — a server failing fifty
        // requests at once uploaded a handful and left the rest for the next restart. `bufferSize` is
        // a CONCURRENCY limit, not an admission limit; the storm guards are the Client's rate limiter
        // and the trigger pipeline's queue, both of which run before anything reaches here.
        // A bundle that exists only here holds the process while it WAITS too (a waiter has not even been attempted): the uploads
        // ahead of it may all be persisted, their back-offs let go, and the process would end with this one never sent.
        const release = holdUnlessPersisted(hint?.persisted);
        return new Promise<UploadResult>((resolve) => {
          waiting.push({ bundle, category, release, resolve });
        });
      }
      return start(bundle, category, holdUnlessPersisted(hint?.persisted));
    },

    async flush(timeout?: number): Promise<boolean> {
      if (inFlight.size === 0) {
        return true;
      }
      const drained = Promise.allSettled([...inFlight]).then(() => true);
      if (timeout === undefined) {
        return drained;
      }
      // The deadline's timer is cleared when the drain wins: left running, a flush(30_000) that drained at once
      // held the process open for the full 30 s.
      const deadline = delay(timeout);
      return Promise.race([drained, deadline.elapsed.then(() => false)]).finally(deadline.cancel);
    },

    drop(reason: DropReason, category: OutcomeCategory): void {
      onOutcome?.({ kind: 'drop', category, reason });
    },

    suspend(): void {
      suspended = true; // every operation now ends at its next retry point
      // Nothing already waiting for a slot gets one: it settles now, and the durable queue keeps its copy.
      // Back-offs first (a wake cannot throw); then each waiter settles even if the outcome sink throws, or one
      // throwing sink would leave the rest of the waiters, and every timer, behind.
      for (const wake of [...sleepers]) {
        wake(); // clears the back-off's timer and lets its operation see the suspension
      }
      for (const next of waiting.splice(0)) {
        next.release();
        disposeBody(next.bundle);
        const error = suspendedError();
        try {
          next.resolve(fail(error, next.category));
        } catch {
          next.resolve({ ok: false, error }); // the sink threw; the bundle still settles, retryable
        }
      }
    },

    resume(): void {
      suspended = false;
    },
    hold: held.hold,
  };
}
