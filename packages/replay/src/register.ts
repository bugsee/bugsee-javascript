// @bugsee/replay — the wiring entry. `registerReplay` composes the built pieces into a launched
// client: it creates the rrweb recorder capture-provider (with the fail-closed masking) + installs it
// (`client.addCaptureProvider`), and registers the `replay.bin` encoder into the client's shared
// `fileEncoders` map (read at each report's bundle assembly). The browser launch lazy-`import()`s this
// module + calls `registerReplay` when the `replay` option is truthy. Returns the recorder so the
// caller can wire `client.startBlackout` → its blackout controls (or pass `blackout`, and the recorder follows it).
import {
  type BlackoutGate,
  type CaptureProvider,
  type FileStreamEncoder,
  readCallerOptions,
} from '@bugsee/core';
import { record as rrwebRecord, type WorkerScriptURLPolicy } from '@bugsee/rrweb';
import { encodeReplay } from './encoder';
import type { GzipWorkerOptions } from './gzip-worker';
import { createLazyGzipWorker } from './gzip-worker-lazy';
import { type ReplayMaskingOptions, resolveReplayMaskingOptions } from './masking';
import { probeRecorderPatches } from './patch-probe';
import {
  type AdaptiveCheckoutOptions,
  type CanvasRecordConfig,
  createReplayCaptureProvider,
  type ReplayRecorder,
  type ReplayRecordFn,
} from './recorder';
import { createReplayStreamEncoder } from './stream-encoder';

/**
 * Whether the canvas snapshot worker can be built on this page (the vendored recorder's P30 probe: the real worker, built
 * through `policy`, else the recorder's own `bugsee-rrweb` Trusted Types policy, else plain strings, then terminated). A
 * recorder without the probe (a swapped `record`) answers `true`: nothing is known to be refused.
 */
export function canBuildCanvasWorker(
  policy?: WorkerScriptURLPolicy,
  record: ReplayRecordFn = rrwebRecord,
): boolean {
  return record.canBuildCanvasWorker?.(policy) ?? true;
}

/** The client surface `registerReplay` needs (structural — no hard @bugsee/core client dep). */
export interface ReplayClientLike {
  addCaptureProvider(provider: CaptureProvider): void;
}

/** The shared `fileEncoders` map `registerReplay` writes its `replay` encoder into. */
export interface ReplayFileEncoders {
  replay?: (payloads: unknown[]) => Uint8Array;
}

/** The shared `streamEncoders` map `registerReplay` writes its streaming `replay` encoder into (when given one). */
export interface ReplayStreamEncoders {
  replay?: FileStreamEncoder;
}

export interface RegisterReplayOptions extends ReplayMaskingOptions {
  /** Full-snapshot cadence (ms) — bounds the retained ring window. Default 60000. */
  checkoutEveryNms?: number;
  /** Stretch the cadence for pages whose snapshot is expensive; `checkoutEveryNms` is then the floor. Unset = pinned. */
  adaptiveCheckout?: AdaptiveCheckoutOptions;
  /** Test/advanced seam: the rrweb record fn. Default the real `@bugsee/rrweb` `record`. */
  record?: ReplayRecordFn;
  /** Opt-in canvas recording (from `@bugsee/replay-canvas`); absent ⇒ DOM-only replay (unchanged). */
  canvas?: CanvasRecordConfig;
  /** Internal-error sink. Today: an invalid masking selector that was dropped and escalated —
   *  without it the downgrade is silent, which is precisely how the original fail-open survived. */
  onError?: (error: unknown) => void;
  /** The client's shared stream-encoder map: when given, the streaming `replay.bin` encoder is registered into it. */
  streamEncoders?: ReplayStreamEncoders;
  /**
   * OPT-IN (#482): gzip the replay on a dedicated worker at report time instead of on the main thread (Chromium compresses on the calling
   * thread: about 60-70 ms per 8.5 MB event, of which the worker leaves about 10 ms there). Needs `streamEncoders`. The worker code is a lazy chunk;
   * the worker lives from the provider's start to its stop. A page that refuses it (CSP `worker-src`, Trusted Types) or a worker that fails,
   * crashes or times out costs nothing but one `onError` and the main-thread gzip, for that report too.
   */
  compressionWorker?: Pick<GzipWorkerOptions, 'workerUrl' | 'trustedTypesPolicy' | 'timeoutMs'>;
  /** The client's blackout gate (`client.getService(BlackoutToken)`): the recorder pauses/resumes with it. */
  blackout?: BlackoutGate;
  /** Called once the recorder's opening FullSnapshot is in the store, or once none will be (see `ReplayCaptureProviderOptions`). */
  onOpening?: (base: number | undefined) => void;
  /** Called right before the recorder restarts (see `ReplayCaptureProviderOptions.onRebase`). */
  onRebase?: () => void;
}

/**
 * Wire session replay into a launched client: install the rrweb recorder (fail-closed masking) + register
 * the `replay.bin` encoder. Returns the recorder (its `startBlackout`/`stopBlackout` for the caller to wire),
 * or `undefined` in a DOM-less host, where there is nothing to record and nothing to blackout.
 */
export function registerReplay(
  client: ReplayClientLike,
  fileEncoders: ReplayFileEncoders,
  givenOptions: RegisterReplayOptions = {},
): ReplayRecorder | undefined {
  // Self-skip where the global this source depends on is absent — the same contract every cross-runtime
  // capture interceptor honours (@bugsee/capture's sse/web-socket interceptors return from onActivate when
  // their constructor is missing). rrweb records the DOM, so without a `document` there is nothing to
  // record and `record()` would throw on the first call.
  //
  // This is DEFENCE IN DEPTH: `@bugsee/browser`'s launch already refuses to `import()` this module without
  // a DOM, and that gate — not this one — is what keeps the ~56KB rrweb chunk off an SSR render. This one
  // covers the paths that reach the module anyway: a consumer calling `registerReplay` directly, or a
  // bundler that resolves the dependency eagerly instead of code-splitting it.
  //
  // SILENT, deliberately — no `onError`. Replay is ON BY DEFAULT (an opt-OUT), so a DOM-less host is a
  // supported environment rather than a misconfiguration, and reporting it would fire an internal error on
  // every single server render of every SSR framework. It is not actionable either: meta-framework
  // integrations share one options object across the server and the client render, so an explicit
  // `replay: true` legitimately arrives here on the server.
  //
  // The check comes FIRST, before the masking resolver — selector validation parses against the DOM.
  if ((globalThis as unknown as { document?: unknown }).document === undefined) {
    return undefined;
  }
  // Read ONCE, guarded (round 22): a consumer calling `registerReplay` directly handed its options raw to a dozen reads, so a revoked
  // Proxy threw out of the call and an options class's getters were read as absent by the masking resolver's own-key walk.
  const options = readCallerOptions<RegisterReplayOptions>('registerReplay', givenOptions);
  const provider = createReplayCaptureProvider({
    record: options.record ?? rrwebRecord,
    masking: resolveReplayMaskingOptions(options, { onError: options.onError }),
    ...(options.checkoutEveryNms !== undefined
      ? { checkoutEveryNms: options.checkoutEveryNms }
      : {}),
    ...(options.adaptiveCheckout !== undefined
      ? { adaptiveCheckout: options.adaptiveCheckout }
      : {}),
    ...(options.canvas !== undefined ? { canvas: options.canvas } : {}),
    ...(options.blackout !== undefined ? { blackout: options.blackout } : {}),
    ...(options.onError !== undefined ? { onError: options.onError } : {}),
    ...(options.onOpening !== undefined ? { onOpening: options.onOpening } : {}),
    ...(options.onRebase !== undefined ? { onRebase: options.onRebase } : {}),
    // rrweb's patches on methods the application calls are on its stack: registered as the SDK's own once recording runs.
    probePatches: (done) => probeRecorderPatches(undefined, undefined, done),
  });
  // The optional report-time gzip worker lives exactly as long as the provider runs (stop() terminates it; a restart builds it again).
  const gzipWorker =
    options.compressionWorker !== undefined && options.streamEncoders !== undefined
      ? createLazyGzipWorker({
          ...options.compressionWorker,
          ...(options.onError !== undefined ? { onError: options.onError } : {}),
        })
      : undefined;
  if (gzipWorker !== undefined) {
    const start = provider.start.bind(provider);
    const stop = provider.stop.bind(provider);
    // A stop that lands INSIDE start() (the recorder allows it from its opening hook) must not be followed by a worker start.
    let stops = 0;
    provider.start = (container): void => {
      const before = stops;
      start(container);
      if (stops === before) gzipWorker.start();
    };
    provider.stop = (): void => {
      stops += 1;
      try {
        stop();
      } finally {
        gzipWorker.stop();
      }
    };
  }
  client.addCaptureProvider(provider);
  // Register the encoder into the SHARED map the client reads at assembly time — so the next report's
  // `replay` entries serialize to the gzipped `replay.bin`.
  fileEncoders.replay = encodeReplay;
  if (options.streamEncoders !== undefined) {
    options.streamEncoders.replay = createReplayStreamEncoder(gzipWorker);
  }
  return provider;
}
