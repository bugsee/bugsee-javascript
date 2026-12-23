import { ArrayBufferIsView, ArrayIsArray, MathMin, NumberIsFinite } from '@bugsee/util';
import { GZIP_WORKER_SOURCE } from './gzip-worker-source';
import type { GzipJob, GzipWorker } from './gzip-worker-types';

// The optional GZIP WORKER (#482), host side: builds the worker, talks to it, and decides when a report may use it. What the worker does
// is in `gzip-worker-source.ts`; how a report falls back to the main thread is in `stream-encoder.ts` (the posted text is kept until
// the worker answered). A worker that cannot be built or started, that dies, fails or refuses a job, or answers late is never an error for a
// report: `begin()` then answers `undefined` (gzip on the main thread, as without the option), a job in flight REJECTS `finish()` (the
// report is gzipped on the main thread from the kept text), and `onError` is told ONCE. A `stop()` does the same, silently.

// What a `done` answer must carry: byte arrays (checked by shape: a worker's arrays can come from another realm, so `instanceof` would
// refuse them), at least one of them non-empty (a gzip stream is never empty; empty chunks beside real ones add nothing and are fine).
const wellFormedParts = (parts: unknown): parts is Uint8Array[] =>
  ArrayIsArray(parts) &&
  parts.every((part) => ArrayBufferIsView(part)) &&
  parts.some((part) => part.byteLength > 0);

/** The Trusted Types policy name the SDK's own gzip worker uses (add it to a `trusted-types` allowlist, or pass a `trustedTypesPolicy`). */
export const GZIP_WORKER_POLICY_NAME = 'bugsee-worker';

/** An application's own policy: anything with `createScriptURL(url)`, or a function from the URL to what `new Worker` accepts. */
export type ScriptUrlPolicy =
  | { createScriptURL(url: string): unknown }
  | ((url: string) => unknown);

export interface GzipWorkerOptions {
  /** A self-hosted copy of the worker (`GZIP_WORKER_SOURCE`, from `@bugsee/replay/gzip-worker-source`, written to a file) instead of a `blob:` one, for a CSP that allows a same-origin worker only. */
  workerUrl?: string;
  /** Trusted Types: the application's own policy, tried first; else the SDK's named `bugsee-worker`; else the plain string. */
  trustedTypesPolicy?: ScriptUrlPolicy;
  /** How long a report waits for the worker's answer after the last batch before gzipping itself, ms. Default 10000. */
  timeoutMs?: number;
  /** Told ONCE if the worker cannot be used (built, started, died, timed out). */
  onError?: (error: unknown) => void;
  /** Host constructors; default the global ones. A seam for tests. */
  host?: GzipWorkerHost;
}

export interface WorkerLike {
  postMessage(message: unknown, transfer?: unknown[]): void;
  terminate(): void;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onmessageerror: ((event: unknown) => void) | null;
}

export interface GzipWorkerHost {
  Worker?: new (url: unknown) => WorkerLike;
  Blob?: new (parts: string[], options: { type: string }) => unknown;
  URL?: { createObjectURL(blob: unknown): string; revokeObjectURL(url: string): void };
  trustedTypes?: {
    createPolicy(name: string, rules: { createScriptURL(url: string): string }): unknown;
  };
  setTimeout?: (callback: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
}

/** A {@link GzipWorker} that must be stopped: `start()` builds the worker (again after a `stop()`), `stop()` terminates it. */
export interface ManagedGzipWorker extends GzipWorker {
  start(): void;
  stop(): void;
}

// The named policy is PRIVATE to this module and blesses only the one URL about to be handed to `new Worker` (no other script on the page
// can mint a TrustedScriptURL through it). No `default` policy is ever created. A refused name (an allowlist without it, or a duplicate)
// is remembered as `null`.
let allowedUrl: string | undefined;
let named: { createScriptURL(url: string): unknown } | null | undefined;
let namedFor: GzipWorkerHost['trustedTypes'] | undefined;

function namedPolicy(
  tt: NonNullable<GzipWorkerHost['trustedTypes']>,
): { createScriptURL(url: string): unknown } | null {
  if (named !== undefined && namedFor === tt) return named;
  namedFor = tt;
  named = null;
  try {
    named = tt.createPolicy(GZIP_WORKER_POLICY_NAME, {
      createScriptURL: (url) => {
        if (url !== allowedUrl) throw new TypeError('bugsee-worker: only the gzip worker URL');
        return url;
      },
    }) as typeof named;
  } catch {
    named = null; // the page's allowlist lacks the name: as if there were no policy
  }
  return named;
}

/** Build the worker from `url`, trying what the application's policy makes of it, then the named policy's, then the string itself. */
function construct(
  host: GzipWorkerHost,
  url: string,
  policy: ScriptUrlPolicy | undefined,
): WorkerLike {
  const Ctor = host.Worker;
  if (typeof Ctor !== 'function') throw new Error('bugsee: Worker is not available');
  const candidates: Array<() => unknown> = [];
  if (policy !== undefined) {
    candidates.push(() =>
      typeof policy === 'function' ? policy(url) : policy.createScriptURL(url),
    );
  }
  const tt = host.trustedTypes;
  if (tt !== undefined) {
    candidates.push(() => {
      allowedUrl = url;
      try {
        return namedPolicy(tt)?.createScriptURL(url);
      } finally {
        allowedUrl = undefined;
      }
    });
  }
  candidates.push(() => url);
  let failure: unknown;
  for (const candidate of candidates) {
    try {
      const value = candidate();
      if (value == null) continue; // a policy that answered nothing
      return new Ctor(value);
    } catch (error) {
      failure = error; // refused: the next candidate, the page's own error last
    }
  }
  throw failure;
}

interface Pending {
  resolve(chunks: Uint8Array[]): void;
  reject(error: unknown): void;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMER_MS = 2 ** 31 - 1;

export function createGzipWorker(options: GzipWorkerOptions = {}): ManagedGzipWorker {
  const host: GzipWorkerHost = options.host ?? (globalThis as unknown as GzipWorkerHost);
  // `setTimeout` fires at once for a delay it cannot hold (NaN, <= 0, above 2^31 - 1): such a value is not a deadline, the default applies.
  const timeoutMs =
    typeof options.timeoutMs === 'number' &&
    NumberIsFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? MathMin(options.timeoutMs, MAX_TIMER_MS)
      : DEFAULT_TIMEOUT_MS;
  let state: 'idle' | 'starting' | 'ready' | 'dead' = 'idle';
  let blobUrl: string | undefined;
  let worker: WorkerLike | undefined;
  let nextJob = 0;
  const pending = new Map<number, Pending>();
  // A job the worker failed BEFORE its report asked for the answer (`begin` threw there): kept so that `finish` rejects at once, not after a timeout.
  const early = new Map<number, Error>();

  const tell = (error: unknown): void => {
    try {
      options.onError?.(error);
    } catch {
      // the host's sink threw: nothing left to tell
    }
  };
  const revoke = (): void => {
    if (blobUrl !== undefined) {
      try {
        host.URL?.revokeObjectURL(blobUrl);
      } catch {
        // nothing to release
      }
      blobUrl = undefined;
    }
  };
  // Every job in flight is rejected (its report gzips itself) and the worker is gone for good until the next `start()`.
  const die = (reason: string, error?: unknown): void => {
    if (state === 'dead') return;
    state = 'dead';
    revoke();
    try {
      worker?.terminate();
    } catch {
      // already gone
    }
    worker = undefined;
    const lost = new Error(`bugsee: gzip worker ${reason}`);
    for (const job of [...pending.values()]) job.reject(lost);
    pending.clear();
    if (error !== undefined) tell(error);
  };

  const start = (): void => {
    if (state !== 'idle' && state !== 'dead') return;
    state = 'starting';
    let built: WorkerLike;
    try {
      let url = options.workerUrl;
      if (url === undefined) {
        const Blob = host.Blob;
        const Url = host.URL;
        if (typeof Blob !== 'function' || Url === undefined) {
          throw new Error('bugsee: Blob URLs are not available');
        }
        url = blobUrl = Url.createObjectURL(
          new Blob([GZIP_WORKER_SOURCE], { type: 'text/javascript' }),
        );
      }
      built = construct(host, url, options.trustedTypesPolicy);
    } catch (error) {
      worker = undefined;
      die(
        'could not be built',
        new Error(
          `bugsee: the gzip worker could not be built (${String(error)}); reports gzip on the main thread`,
        ),
      );
      return;
    }
    worker = built;
    built.onmessage = (event) => {
      if (worker !== built) return; // a worker that was replaced (stop, then start) has no say
      const m = (event.data ?? {}) as {
        op?: string;
        job?: number;
        parts?: Uint8Array[];
        error?: string;
      };
      if (m.op === 'ready') {
        if (state === 'starting') {
          state = 'ready';
          revoke(); // the blob URL has done its job once the worker runs
        }
      } else if (m.op === 'unsupported') {
        die(
          'has no CompressionStream',
          new Error(
            'bugsee: the gzip worker has no CompressionStream; reports gzip on the main thread',
          ),
        );
      } else {
        const answer = pending.get(m.job as number);
        pending.delete(m.job as number);
        if (m.op === 'done' && wellFormedParts(m.parts)) {
          answer?.resolve(m.parts);
        } else {
          // A job the worker failed: that report is gzipped on the main thread, and so is every later one (the worker is not trusted
          // again until the provider restarts), with ONE onError.
          // (A `done` whose parts are not a non-empty array of byte arrays is a worker file from another version: the same failure.)
          const reason =
            m.op === 'done' ? 'the worker answered with no usable parts' : String(m.error);
          const error = new Error(reason);
          if (answer !== undefined) answer.reject(error);
          else early.set(m.job as number, error);
          die(
            'failed a report',
            new Error(
              `bugsee: the gzip worker failed a report (${reason}); reports gzip on the main thread`,
            ),
          );
        }
      }
    };
    // A worker that never starts (a CSP `worker-src` that blocks the blob, a network error for `workerUrl`) fires `error`, not a throw.
    built.onerror = () =>
      worker === built &&
      die(
        'failed',
        new Error(
          'bugsee: the gzip worker failed to start or crashed; reports gzip on the main thread',
        ),
      );
    built.onmessageerror = () =>
      worker === built &&
      die(
        'sent an unreadable message',
        new Error('bugsee: the gzip worker sent an unreadable message'),
      );
    try {
      built.postMessage({ op: 'init' });
    } catch (error) {
      die(
        'refused its first message',
        new Error(
          `bugsee: the gzip worker refused its first message (${String(error)}); reports gzip on the main thread`,
        ),
      );
    }
  };

  return {
    start,
    stop: () => {
      die('was stopped');
    },
    begin(): GzipJob | undefined {
      const current = worker;
      if (state !== 'ready' || current === undefined) return undefined;
      const job = nextJob++;
      let finished = false;
      let failed: Error | undefined;
      const send = (message: unknown): void => {
        try {
          current.postMessage(message);
        } catch (error) {
          failed ??= new Error(`bugsee: gzip worker refused a message: ${String(error)}`);
          // A worker that refuses a message is not trusted with the next report either (unless it was replaced since: then it has no say).
          if (worker === current) die('refused a message', failed);
        }
      };
      send({ op: 'begin', job });
      return {
        push: (s) => {
          if (!finished && failed === undefined) send({ op: 'push', job, s });
        },
        finish: () =>
          new Promise<Uint8Array[]>((resolve, reject) => {
            if (failed !== undefined) return reject(failed);
            const lost = early.get(job);
            if (lost !== undefined) {
              early.delete(job);
              return reject(lost);
            }
            // Only the worker this job began on can answer it: a report that spans a stop and a restart is not sent to the new one.
            if (state !== 'ready' || worker !== current)
              return reject(new Error('bugsee: gzip worker is gone'));
            finished = true;
            const timer = host.setTimeout?.(() => {
              pending.delete(job);
              reject(new Error('bugsee: gzip worker timed out'));
              // A worker that stopped answering is not trusted with the next report either.
              die(
                'timed out',
                new Error(
                  `bugsee: the gzip worker did not answer within ${timeoutMs} ms; reports gzip on the main thread`,
                ),
              );
            }, timeoutMs);
            const settle = (done: () => void): void => {
              if (timer !== undefined) host.clearTimeout?.(timer);
              done();
            };
            pending.set(job, {
              resolve: (chunks) => settle(() => resolve(chunks)),
              reject: (error) => settle(() => reject(error)),
            });
            send({ op: 'end', job });
            if (failed !== undefined) {
              pending.delete(job);
              settle(() => reject(failed));
            }
          }),
        abort: () => {
          finished = true;
          pending.delete(job);
          if (state === 'ready') send({ op: 'abort', job });
        },
      };
    },
  };
}
