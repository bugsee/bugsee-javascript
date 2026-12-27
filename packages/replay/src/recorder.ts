// @bugsee/replay — the rrweb recorder capture-provider. Mirrors @bugsee/capture's
// log-provider: it subscribes to a SOURCE (rrweb `record`) and routes each event to the aggregator as a
// `replay` capture entry — so replay events flow through the existing rolling ring / redaction / bounding
// pipeline for free (one uniform data model). `checkoutEveryNms` (a full snapshot cadence) bounds the ring
// window; `startBlackout()` pauses VISUAL capture only.
//
// The `record` fn is INJECTED (the real one from `@bugsee/rrweb`, or a fake in tests), so this unit needs no
// real DOM.
import { type BlackoutGate, type CaptureProvider, CaptureProviderBase } from '@bugsee/core';
import { sanitizeLocationUrl } from '@bugsee/protocol';
import type {
  eventWithTime,
  listenerHandler,
  recordOptions,
  WorkerScriptURLPolicy,
} from '@bugsee/rrweb';
import { MathMax, MathMin, NumberIsFinite } from '@bugsee/util';
import { createIframeGuard } from './iframe-guard';
import type { ResolvedReplayMasking } from './masking';
import {
  installSensitiveStamp,
  type SensitiveStamp,
  type SensitiveStampEnv,
} from './sensitive-stamp';
import { type NodeLookup, scrubEventUrls } from './url-attributes';

/**
 * The rrweb `record` function shape (from `@bugsee/rrweb`), with the fork's `record.flush()` (P17): it emits at once what the
 * recorder holds for a later task.
 */
export type ReplayRecordFn = ((
  options: recordOptions<eventWithTime>,
) => listenerHandler | undefined) & {
  flush?: () => void;
  /** rrweb's static full-snapshot trigger; used for the adaptive checkout cadence when present. */
  takeFullSnapshot?: (isCheckout?: boolean) => void;
  /** The fork's P26: the recorder's own main-thread time on the last full snapshot, readable when its FullSnapshot is emitted. */
  lastSnapshotCost?: () => number | undefined;
  /** rrweb's mirror of the live DOM: which node an event's id stands for (`<style>` text changes are told apart by it). */
  mirror?: { getNode(id: number): ReturnType<NodeLookup> };
  /**
   * The fork's P30: whether the canvas snapshot worker can be built on this page (through `policy`, else the recorder's own
   * `bugsee-rrweb` Trusted Types policy, else plain strings), by building and terminating it.
   */
  canBuildCanvasWorker?: (policy?: WorkerScriptURLPolicy) => boolean;
};

/**
 * Adaptive checkout cadence: the next full snapshot is due `clamp(cost x costFactor, checkoutEveryNms, maxEveryNms)`
 * after the last one, where `cost` is the measured main-thread time of that snapshot (rrweb's Meta to the end of
 * capturing the FullSnapshot, i.e. serialization + masking + the SDK's own work). A small DOM (cost x factor below the
 * base) keeps exactly the base cadence; a very large one is stretched up to the ceiling. Trade-off: a longer interval
 * means a longer replay prefix after the ring evicts (up to window + interval). The recorder's part is the fork's
 * `record.lastSnapshotCost()` (P26: its own main-thread time, without the gaps a sliced pass yields to the page), plus this
 * provider's work on the FullSnapshot. With an older bundle, a snapshot this provider requests is timed from the request
 * (a sliced pass emits its Meta at its END, so the Meta cannot start the clock): wall time across slices, which overstates
 * the cost on a busy page, never past `maxEveryNms`.
 */
export interface AdaptiveCheckoutOptions {
  /** Ceiling of the stretched interval, ms. A value below the base is ignored (the base is the floor). */
  maxEveryNms: number;
  /** Snapshot cost multiplier. Default 300 (a snapshot may cost at most ~0.33 % of the time between snapshots). */
  costFactor?: number;
}

/** Default `AdaptiveCheckoutOptions.costFactor`. */
export const DEFAULT_CHECKOUT_COST_FACTOR = 300;

/**
 * Opt-in canvas-recording options, produced by `@bugsee/replay-canvas` and spread into the rrweb
 * `record()` call. rrweb 2.1.0 records canvas by options alone (`recordCanvas` + `sampling.canvas` fps +
 * `dataURLOptions`) — the canvas recorder is already inside the fork's `record` bundle, so there is no
 * manager to inject. `undefined` ⇒ DOM-only replay (unchanged).
 */
export interface CanvasRecordConfig {
  recordCanvas: true;
  /** Canvas sampling: a frames-per-second number, or `'all'` for every frame. */
  sampling: { canvas: 'all' | number };
  /** Snapshot image encoding, e.g. `{ type: 'image/webp', quality: 0.6 }`. */
  dataURLOptions: { type: string; quality: number };
  /**
   * A Trusted Types policy (an object with `createScriptURL`) or a `(url) => TrustedScriptURL` function that the canvas snapshot
   * worker's URL goes through, for a page whose `trusted-types` allowlist refuses the recorder's own `bugsee-rrweb` policy.
   */
  workerScriptURLPolicy?: WorkerScriptURLPolicy;
}

/**
 * rrweb's opening Meta event (type 4) carries the raw `location.href` (`?code=…`, `#access_token=…`, userinfo), which is
 * not DOM and so never passes through the masking. Its `href` goes through the same location sanitizer as the `url`
 * trace; every other event is passed through untouched (the same object).
 */
function withSafeHref(event: eventWithTime): eventWithTime {
  const data = (event as { type: number; data?: { href?: unknown } }).data;
  if ((event as { type: number }).type !== 4 || typeof data?.href !== 'string') {
    return event;
  }
  return { ...event, data: { ...data, href: sanitizeLocationUrl(data.href) } } as eventWithTime;
}

/**
 * The recorder's performance options (the Bugsee rrweb fork, BUGSEE_PORT.md P9-P16; bugsee-javascript#481, #484). Each
 * bounds how long the recorder holds the main thread when the page is large or changes a lot; none changes what a
 * replay shows:
 *   - `mutationStorm`: a batch that adds most of the page (at least 5,000 nodes and 75 % of the page) is recorded as a
 *     checkout (a fresh Meta + FullSnapshot) instead of one add per node; while the page adds more than 10,000 nodes a
 *     second, mutations are emitted once per 150 ms instead of once per observer callback;
 *   - `sliceSnapshot`: a full snapshot is serialized in slices of 30 ms (at most 2 s in all), and its Meta +
 *     FullSnapshot are emitted together when it is done, masked as of then. Other events wait for it, so the stream
 *     keeps its shape: a FullSnapshot still follows its Meta and precedes the events that depend on it;
 *   - `sliceMutations`: a large mutation batch is walked and emitted in parts of 30 ms; each part applies on its own
 *     (its nodes' parents were sent before it), and values held across tasks are re-masked before they go out. A
 *     batch that adds or moves at least 50 nodes (`afterFrameMinNodes`) is serialized after the next frame, not in the
 *     task that wrote the DOM (whose layout the serializer would force); a click or selection on its nodes waits for it;
 *   - `moveInPlace`: an element moved (a sort, a reorder, a drag between lists) is recorded as one add of itself, with
 *     its id; the replayer keeps its subtree. Anything a mask or block rule reads that changed, a frame or media inside,
 *     or a different masking context makes it an ordinary move (its subtree serialized again). Sorting 500 rows on the
 *     #472 page: 75 KB instead of a 5.9 MB checkout. Needs a replayer that reuses a node for an add of a known id whose
 *     serialized form is unchanged (rrweb 2.x; checked against 2.2.2) and event transformations that are a function of
 *     the node (this provider's URL scrubbing). The iframe guard needs nothing either: a frame is never moved in place,
 *     nor is anything moved across documents (each document's recorder sees only its own half of such a move).
 * A recording that stops (blackout, checkout, stop) emits what is pending at once; this provider's session check then
 * drops it, as it drops every late event of a stopped session.
 */
export const RECORDER_PERFORMANCE = {
  mutationStorm: {},
  sliceSnapshot: {},
  sliceMutations: { afterFrameMinNodes: 50 },
  moveInPlace: true,
} as const satisfies Pick<
  recordOptions<eventWithTime>,
  'mutationStorm' | 'sliceSnapshot' | 'sliceMutations' | 'moveInPlace'
>;

/** The recorder's performance options, or `false` for none (rrweb's own synchronous behavior). */
export type RecorderPerformance = Pick<
  recordOptions<eventWithTime>,
  'mutationStorm' | 'sliceSnapshot' | 'sliceMutations' | 'moveInPlace'
>;

export interface ReplayCaptureProviderOptions {
  /** The rrweb record function (`@bugsee/rrweb` `record`). */
  record: ReplayRecordFn;
  /** Fail-closed masking/blocking config. */
  masking: ResolvedReplayMasking;
  /** Full-snapshot cadence (ms) — bounds the retained ring window to one interval. Default 60000. */
  checkoutEveryNms?: number;
  /**
   * Stretch the cadence for pages whose snapshot is expensive (see `AdaptiveCheckoutOptions`). `checkoutEveryNms` is then the
   * floor. Ignored (rrweb keeps the static `checkoutEveryNms`) when the record function cannot take a snapshot itself. Leave it
   * unset to pin the cadence.
   */
  adaptiveCheckout?: AdaptiveCheckoutOptions;
  /** Monotonic clock in ms for the snapshot cost (default `performance.now()`, else `Date.now()`). */
  now?: () => number;
  /** Opt-in canvas recording (from `@bugsee/replay-canvas`); `undefined` ⇒ DOM-only (unchanged). */
  canvas?: CanvasRecordConfig;
  /** The recorder's performance options. Default `RECORDER_PERFORMANCE`; `false` turns them all off (benchmark baseline). */
  performance?: RecorderPerformance | false;
  /**
   * The client's blackout gate. The recorder follows it (pause on start, FRESH-SNAPSHOT resume on end),
   * and a blackout already in force when the recorder starts means it never records at all — which matters
   * because replay is lazy-loaded and can resolve after the app called `startBlackout()`.
   */
  blackout?: BlackoutGate;
  /** Sink for a recorder-level degradation (canvas recording given up after repeated restarts). */
  onError?: (error: unknown) => void;
  /**
   * Registers the frames of rrweb's patches on application-called methods as the SDK's own (`probeRecorderPatches`). Started right
   * after a recording started; it calls `done` once it ran (at once, or after `load` on a page still loading), and returns a cancel for
   * a probe still waiting. A recording that ends first cancels it (its patches are gone) and the next recording starts it again; once
   * it ran, or if it throws, it is never started again. Never stops the recording.
   */
  probePatches?: (done: () => void) => () => void;
  /**
   * Called ONCE per opening: when the first recording's opening FullSnapshot has been captured (it is in the store when this runs),
   * or when none will be: the recorder never started (a blackout already in force, `record()` gave no handle) or its first
   * recording ended before its snapshot was captured (a blackout, stop). Each `checkout()` is a new opening and calls it again
   * once its snapshot is captured or will not come (a blackout: at once), and so does the end of a blackout. `base` is the
   * captured FullSnapshot's timestamp (the entry's, so a reader can find that very entry and tell whether the store kept it),
   * `undefined` when none was captured. With `sliceSnapshot` the snapshot comes in a later task than `record()`
   * (up to `maxDurationMs`, 2 s), so "the recorder exists" no longer means "its base is in the store". A throw is swallowed.
   */
  onOpening?: (base: number | undefined) => void;
  /**
   * Called right before the recorder restarts (a `checkout()`, the end of a blackout): until `onOpening` follows, the store
   * holds no base of the new recording. A throw is swallowed.
   */
  onRebase?: () => void;
  /** Where the show-password stamp watches for `type` flips (default: the host document). Test seam; the stamp itself cannot be switched off. */
  sensitiveStamp?: SensitiveStampEnv;
}

/** A capture provider that also exposes blackout controls (wired to the client `startBlackout`). */
export interface ReplayRecorder extends CaptureProvider {
  /**
   * Suspend replay capture (errors/network/logs continue). The rrweb recorder is STOPPED through its stop
   * handle, not merely muted: its DOM observers (mutation, input, scroll, ...) are disconnected for the whole
   * window, so nothing from it is emitted or buffered. LIMIT: rrweb's own canvas recorder does not release
   * everything on stop (an image-bitmap Worker per FPS-sampled start and two requestAnimationFrame loops per
   * `sampling: 'all'` start stay alive in the fork); they emit nothing into the stream because the stopped
   * session's `emit` is dead, but they are why canvas restarts are bounded (see `MAX_CANVAS_STARTS`).
   */
  startBlackout(): void;
  /**
   * Resume replay capture by restarting the recorder, which opens with a fresh Meta + FullSnapshot. The
   * intermediate mutations were never recorded, so none of them can be replayed.
   *
   * CAVEAT (privacy): the fresh snapshot is taken from the LIVE DOM at the moment blackout ends, so it
   * contains whatever the DOM holds then. With `maskAllInputs: false` (or an unmasked field) that includes
   * values the user typed DURING the blackout, if the sensitive view is still on screen. Integrators must
   * call `endBlackout()` only after the sensitive view is gone. A pair of `bugsee.blackout` custom events
   * brackets the span in the stream.
   */
  stopBlackout(): void;
  /**
   * Restart the recorder so the stream continues from a fresh Meta + FullSnapshot, WITHOUT any blackout marker. Used
   * when part of the stream was not persisted (disk pressure): a durable replay that resumes with incremental events
   * the player never saw their base for cannot be replayed, a fresh snapshot makes the resumed tail self-contained.
   * A no-op while blacked out (the end of the blackout restarts it anyway) or when not started. Once started, it re-arms
   * `onOpening` (at once while blacked out, since no snapshot comes from it).
   */
  checkout(): void;
}

/**
 * How many times the recorder may START with canvas recording on (the first start counts). The Bugsee rrweb
 * fork's canvas recorder leaks a Worker and rAF loops on every start/stop cycle and exposes no way to
 * release or pause them, so each blackout restart would add more. Past the bound the recorder restarts
 * DOM-only (canvas contents stop being recorded; the DOM replay and the privacy guarantees are unaffected)
 * and says so once through `onError`.
 */
export const MAX_CANVAS_STARTS = 4;

/** rrweb's default `blockClass` (the recorder is not given another). */
const RRWEB_DEFAULT_BLOCK_CLASS = 'rr-block';

/** rrweb `EventType.Custom`. */
const CUSTOM_EVENT_TYPE = 5;
/**
 * The tag of the rrweb custom events the recorder emits at the start (`payload.active: true`) and end
 * (`false`) of a blackout, so a player can show "blacked out" instead of a frozen pre-blackout screen.
 * Backwards compatible: players that do not know the tag ignore custom events. The viewer rendering is a
 * follow-up.
 */
export const BLACKOUT_MARKER_TAG = 'bugsee.blackout';

/** Monotonic ms where the host has it. */
function defaultNow(): number {
  const perf = (globalThis as unknown as { performance?: { now(): number } }).performance;
  return perf !== undefined ? perf.now() : Date.now();
}

class ReplayCaptureProvider extends CaptureProviderBase implements ReplayRecorder {
  readonly name = 'replay';
  readonly #record: ReplayRecordFn;
  readonly #masking: ResolvedReplayMasking;
  readonly #getNode: NodeLookup = (id) => this.#record.mirror?.getNode(id);
  readonly #checkoutEveryNms: number;
  readonly #adaptive: AdaptiveCheckoutOptions | undefined;
  readonly #now: () => number;
  // Adaptive cadence state of the CURRENT recording session (reset by `#begin`).
  #interval = 0;
  #baseAt: number | undefined;
  #snapshotStart: number | undefined;
  readonly #canvas: CanvasRecordConfig | undefined;
  readonly #performance: RecorderPerformance | undefined;
  readonly #blackout: BlackoutGate | undefined;
  #stop: listenerHandler | undefined;
  readonly #onError: ((error: unknown) => void) | undefined;
  #blackedOut = false;
  #started = false;
  // Whether the opening `bugsee.blackout {active:true}` marker of the CURRENT blackout was emitted; the
  // closing marker is only ever emitted for a blackout that has one, so there is never an orphan `false`.
  #markedStart = false;
  #canvasStarts = 0;
  #canvasDropped = false;
  // Bumped whenever a recording session ends. An `emit` closure belongs to ONE session and is dead after
  // it: a late callback of a stopped session (rrweb throttles scroll/input sampling, and its canvas worker
  // answers asynchronously) is dropped here, so it cannot land in the stream after the blackout began or
  // after the recorder was restarted. This guards OUR stream only; it does not make rrweb release a
  // stopped session's canvas Worker / rAF loops (see MAX_CANVAS_STARTS).
  #session = 0;
  #offBlackout: (() => void) | undefined;
  /** Until the probe RAN (or threw): it is started again on each recording that begins while it is not waiting. */
  #probePatches: ((done: () => void) => () => void) | undefined;
  /** The cancel of a probe waiting for its recording's `load`. */
  #cancelProbe: (() => void) | undefined;
  #onOpening: ((base: number | undefined) => void) | undefined;
  readonly #onOpeningCb: ((base: number | undefined) => void) | undefined;
  readonly #onRebase: (() => void) | undefined;
  readonly #sensitiveStampEnv: SensitiveStampEnv | undefined;
  /** Stamps a revealed password field synchronously (see sensitive-stamp.ts); alive from start to stop. */
  #stamp: SensitiveStamp | undefined;
  /** The stamp scanned the page at its install and no snapshot has begun since: the first `#begin` skips its rescan. */
  #stampScanned = false;

  constructor(options: ReplayCaptureProviderOptions) {
    super();
    this.#record = options.record;
    this.#masking = options.masking;
    this.#checkoutEveryNms = options.checkoutEveryNms ?? 60_000;
    this.#adaptive = options.adaptiveCheckout;
    this.#now = options.now ?? defaultNow;
    this.#canvas = options.canvas;
    this.#performance =
      options.performance === false ? undefined : (options.performance ?? RECORDER_PERFORMANCE);
    this.#blackout = options.blackout;
    this.#onError = options.onError;
    this.#probePatches = options.probePatches;
    this.#onOpening = options.onOpening;
    this.#onOpeningCb = options.onOpening;
    this.#onRebase = options.onRebase;
    this.#sensitiveStampEnv = options.sensitiveStamp;
  }

  /** A new recording is about to open: tell the caller, whose store holds no base of it until `#opened`. */
  #rebase(): void {
    try {
      this.#onRebase?.();
    } catch {
      /* the caller's business, never the recording's */
    }
  }

  /** The opening is settled (captured, or never coming): tell the caller once. */
  #opened(base?: number): void {
    const cb = this.#onOpening;
    this.#onOpening = undefined;
    try {
      cb?.(base);
    } catch {
      /* the caller's business, never the recording's */
    }
  }

  protected onStart(): void {
    this.#started = true;
    // BEFORE any recorder exists, so its observer is notified ahead of rrweb's own.
    this.#stamp = installSensitiveStamp(this.#sensitiveStampEnv);
    if (this.#blackout !== undefined) {
      // Read the gate BEFORE recording: a blackout begun before the lazy replay chunk resolved must never
      // see even the opening snapshot.
      this.#blackedOut = this.#blackout.isActive();
      this.#offBlackout = this.#blackout.onChange((active) => {
        if (active) {
          this.startBlackout();
        } else {
          this.stopBlackout();
        }
      });
    }
    if (!this.#blackedOut) {
      // The install just scanned the page and the snapshot begins right now: this first #begin need not scan again. (Under a
      // blackout the snapshot begins later, at stopBlackout, and rescans then.)
      this.#stampScanned = true;
      this.#begin();
    } else {
      this.#opened(); // nothing is recorded until the blackout ends
    }
  }

  #canvasForThisStart(): CanvasRecordConfig | undefined {
    if (this.#canvas === undefined || this.#canvasDropped) {
      return undefined;
    }
    if (this.#canvasStarts >= MAX_CANVAS_STARTS) {
      this.#canvasDropped = true;
      // `onError` is host code: a throw here must not stop the recorder from starting (replay would stay off).
      try {
        this.#onError?.(
          new Error(
            `replay: canvas recording stopped after ${MAX_CANVAS_STARTS} recorder starts (rrweb cannot release canvas resources on stop); DOM replay continues`,
          ),
        );
      } catch {
        /* a throwing sink is the host's problem, never the recording's */
      }
      return undefined;
    }
    this.#canvasStarts += 1;
    return this.#canvas;
  }

  #begin(): void {
    const session = this.#session;
    // Adaptive only when the record fn can snapshot on request; rrweb's own (static) checkout is then not armed.
    // Invalid numbers (NaN would make every event take a snapshot) fall back to rrweb's own static interval.
    const adaptive =
      this.#adaptive !== undefined &&
      typeof this.#record.takeFullSnapshot === 'function' &&
      NumberIsFinite(this.#adaptive.maxEveryNms) &&
      NumberIsFinite(this.#adaptive.costFactor ?? DEFAULT_CHECKOUT_COST_FACTOR) &&
      NumberIsFinite(this.#checkoutEveryNms) &&
      this.#checkoutEveryNms > 0
        ? this.#adaptive
        : undefined;
    this.#interval = this.#checkoutEveryNms;
    this.#baseAt = undefined;
    // The opening snapshot is requested now (record() below): its cost is timed from here, not from its Meta, which a sliced
    // pass emits at its end, together with the FullSnapshot.
    this.#snapshotStart = adaptive !== undefined ? this.#now() : undefined;
    // One guard per recording session (rrweb ids are only meaningful within one): blocked-iframe content the
    // recorder should never have emitted is removed before capture (see iframe-guard.ts).
    const guard = createIframeGuard({
      blockSelector: this.#masking.blockSelector,
      unblockSelector: this.#masking.unblockSelector,
      blockClass: RRWEB_DEFAULT_BLOCK_CLASS,
      onViolation: (error) => {
        // `onError` is host code: a throw must never reach the recorder.
        try {
          this.#onError?.(error);
        } catch {
          /* a throwing sink is the host's problem, never the recording's */
        }
      },
    });
    // A show-password flip recorded but not yet delivered must be stamped before this snapshot reads the page.
    this.#stamp?.drain();
    // ... and a root the observer cannot see (a shadow root attached after its host was added, a frame that loaded) is looked at again, as is
    // whatever the latch holds: this snapshot is the one that must already carry the stamps.
    if (this.#stampScanned) this.#stampScanned = false;
    else this.#stamp?.rescan();
    const stop = this.#record({
      ...this.#masking,
      // Opt-in canvas options (recordCanvas / sampling.canvas / dataURLOptions); nothing when DOM-only.
      ...this.#canvasForThisStart(),
      ...this.#performance,
      ...(adaptive === undefined ? { checkoutEveryNms: this.#checkoutEveryNms } : {}),
      // Cross-origin iframes are never recorded (privacy). Same-origin iframes are blocked via the masking
      // blockSelector: the recorder serializes a blocked iframe as a placeholder and never enters its document
      // (the Bugsee rrweb fork, `bugsee-port-2.2.0-iframe-block`), and the guard above removes anything of a
      // blocked iframe that reaches `emit` regardless (fail-closed, independent of the recorder).
      recordCrossOriginIframes: false,
      // HTML comments are not recorded: they are recorded raw whatever the masking says, and a replay draws none. A skipped
      // node has no id, so later changes to it are skipped too, and siblings are placed against the next recorded one.
      slimDOMOptions: { comment: true },
      emit: (event) => {
        // rrweb takes its own static-interval checkout synchronously right after this callback, and it never stamps a `tel`/`hidden`
        // flip: stamp whatever is recorded but not yet delivered before it does (an empty `takeRecords()` is the common case).
        this.#stamp?.drain();
        // When this sink's own work on a FullSnapshot starts (the recorder's part is P26's `lastSnapshotCost`).
        const received = adaptive !== undefined && event.type === 2 ? this.#now() : 0;
        // Blackout suspends VISUAL capture only (see startBlackout); a stale session is dead.
        if (session === this.#session && !this.#blackedOut) {
          const safe = guard(event);
          // The guard's report goes to host code, which may have started a blackout (or stopped the recorder)
          // in the meantime: whatever the guard let through is dropped then too.
          if (safe === undefined && event.type === 2 && session === this.#session) {
            // A FullSnapshot the guard dropped is no base, and none comes before the next checkout: a held report stops
            // waiting for one now rather than at its time limit (it would ship without the replay either way). Not when the
            // guard's report restarted the recording (`checkout()`): the new session's own snapshot settles it then.
            this.#opened();
          }
          if (safe !== undefined && session === this.#session && !this.#blackedOut) {
            if (adaptive !== undefined && safe.type === 4) {
              // A snapshot rrweb started on its own (a mutation storm): timed from its Meta, the only start there is. One this
              // provider requested keeps the request time.
              this.#snapshotStart ??= this.#now();
            }
            // rrweb's FullSnapshot (type 2) completes every self-contained base (Meta + FullSnapshot, emitted
            // together at the start, at each checkout and for a mutation storm; with `sliceSnapshot` in a later task
            // than the one that asked, and nothing else in between): flag it so the store keeps the newest base at
            // the window start (StoredEntry.anchor). Flagging the FullSnapshot, not the Meta, means a snapshot the
            // guard dropped never leaves a base that has no snapshot.
            let clean: eventWithTime;
            try {
              // URL attributes (`href`/`src`/`srcset`/…) pass `maskAttributeFn` unmasked (replay needs them): scrub them here (url-attributes.ts).
              clean = withSafeHref(scrubEventUrls(safe, this.#getNode));
            } catch (error) {
              // An event this pass cannot read is dropped, never captured unscrubbed (fail closed), and reported.
              try {
                this.#onError?.(error);
              } catch {
                /* a throwing sink is the host's problem, never the recording's */
              }
              // Dropped: no base will come from it (see the guard's case above), unless `onError` restarted the recording.
              if (safe.type === 2 && session === this.#session) this.#opened();
              return;
            }
            this.capture('replay', safe.timestamp, clean, safe.type === 2);
            if (safe.type === 2) this.#opened(safe.timestamp);
            if (adaptive !== undefined) {
              this.#adapt(adaptive, safe, received);
            }
          }
        }
      },
    });
    // rrweb emits its opening Meta + FullSnapshot before `record()` returns when the snapshot fits in one slice (always,
    // without `sliceSnapshot`): if a report made by the guard on them ended this session (a blackout, stop()), nothing
    // was holding the handle yet, so stop it here. A snapshot finished in a later task finds the handle held.
    if (session !== this.#session) {
      stop?.();
      return;
    }
    if (stop === undefined) this.#opened(); // no recording: no snapshot will come
    this.#stop = stop;
    // A live recording: probe its patches (at once, or once rrweb installed them at `load`).
    if (stop !== undefined && this.#probePatches !== undefined && this.#cancelProbe === undefined) {
      const probe = this.#probePatches;
      let ran = false;
      try {
        const cancel = probe(() => {
          ran = true;
          this.#probePatches = undefined;
          this.#cancelProbe = undefined;
        });
        if (!ran) this.#cancelProbe = cancel;
      } catch {
        this.#probePatches = undefined; // best effort, tried no more: the patches' frames simply stay as they were
      }
    }
  }

  /** After an event was captured: re-measure on a FullSnapshot, or start the next one once the interval has passed. */
  #adapt(adaptive: AdaptiveCheckoutOptions, event: eventWithTime, received: number): void {
    const { type, timestamp } = event;
    if (type === 2) {
      // The recorder's own time (P26), without the gaps a sliced pass yields to the page, plus this sink's work on the
      // FullSnapshot (guard, URL scrub, capture). Without P26 (an older bundle): the span since the request.
      let recorderCost: number | undefined;
      try {
        recorderCost = this.#record.lastSnapshotCost?.();
      } catch {
        recorderCost = undefined;
      }
      const cost =
        typeof recorderCost === 'number' && NumberIsFinite(recorderCost) && recorderCost >= 0
          ? recorderCost + (this.#now() - received)
          : this.#snapshotStart !== undefined
            ? this.#now() - this.#snapshotStart
            : undefined;
      if (cost !== undefined) {
        this.#interval = MathMin(
          MathMax(
            cost * (adaptive.costFactor ?? DEFAULT_CHECKOUT_COST_FACTOR),
            this.#checkoutEveryNms,
          ),
          MathMax(adaptive.maxEveryNms, this.#checkoutEveryNms),
        );
        this.#snapshotStart = undefined;
      }
      this.#baseAt = timestamp;
      return;
    }
    // Only incremental events can start one, as in rrweb's own check, and not an iframe attach (rrweb skips those too).
    const data = (event as { data?: { source?: number; isAttachIframe?: boolean } }).data;
    if (
      type !== 3 ||
      (data?.source === 0 && data.isAttachIframe === true) ||
      (this.#baseAt !== undefined && timestamp - this.#baseAt <= this.#interval)
    ) {
      return;
    }
    if (this.#baseAt === undefined) {
      // The opening FullSnapshot never reached us (dropped fail-closed by the guard or the URL scrub): count the interval
      // from the first incremental event instead, so the session still gets its periodic checkouts (rrweb's own would).
      this.#baseAt = timestamp;
      return;
    }
    // Moved first: the snapshot's own events (and a throw) must not re-request it.
    this.#baseAt = timestamp;
    this.#snapshotStart ??= this.#now(); // timed from the request (see #begin)
    try {
      this.#record.takeFullSnapshot?.(true); // (the emit that led here already drained the stamp)
    } catch (error) {
      try {
        this.#onError?.(error);
      } catch {
        /* a throwing sink is the host's problem, never the recording's */
      }
    }
  }

  #halt(): void {
    // The recording ends and its patches with it: a probe still waiting for them is cancelled (the next recording starts it again).
    const cancel = this.#cancelProbe;
    this.#cancelProbe = undefined;
    try {
      cancel?.();
    } catch {
      /* the probe's own business; the recording ends regardless */
    }
    this.#session += 1;
    this.#stop?.();
    this.#stop = undefined;
  }

  /** A recording ends for good or for a blackout: an opening still pending will not be captured by it. */
  #end(): void {
    this.#halt();
    this.#opened();
  }

  protected override onStop(): void {
    this.#started = false;
    this.#offBlackout?.();
    this.#offBlackout = undefined;
    this.#stamp?.stop();
    this.#stamp = undefined;
    this.#end();
  }

  startBlackout(): void {
    // Mark the span in the stream FIRST (only if this provider was actually recording): the recorder is
    // about to stop, and without a marker the player would show the last pre-blackout frame as if it were
    // still live. It is an rrweb custom event (type 5), ignored by players that do not know the tag.
    if (this.#stop !== undefined) {
      this.#mark(true);
      this.#markedStart = true;
    }
    this.#blackedOut = true;
    this.#end();
  }

  #mark(active: boolean): void {
    const timestamp = Date.now();
    this.capture('replay', timestamp, {
      type: CUSTOM_EVENT_TYPE,
      data: { tag: BLACKOUT_MARKER_TAG, payload: { active } },
      timestamp,
    });
  }

  /**
   * A report snapshot is about to cut the stream (CaptureProvider.prepareSnapshot). With `afterFrameMinNodes`, sliced and
   * coalesced batches, the recorder holds the newest changes for a later task (up to a frame, or the parts of a large batch);
   * `record.flush()` emits them now, so the replay ends with the page as it was when the report was made, not a frame or
   * more before (the change that caused the failure). Nothing while no recording runs or during a blackout. What a sliced
   * snapshot in progress holds stays held (completing it could be a long task): the replay then ends at the previous base.
   *
   * COST (deliberate): the flush is not time-sliced. It serializes what is held in this task, so a report made while a
   * large batch waits (a list of thousands of rows waiting for the frame, or the rest of a sliced batch) pays for that
   * batch at once, the cost slicing would have spread over a few frames, not more. That batch is usually the change the
   * failure came from, so the replay keeps it. A snapshot in progress, the one unbounded case, is not completed.
   */
  prepareSnapshot(): void {
    if (this.#stop === undefined || this.#blackedOut) {
      return;
    }
    try {
      this.#stamp?.drain();
      this.#record.flush?.();
    } catch (error) {
      try {
        this.#onError?.(error);
      } catch {
        /* a throwing sink is the host's problem, never the report's */
      }
    }
  }

  checkout(): void {
    if (!this.#started) {
      return;
    }
    // A new opening: whoever waits for a base (a report held across a restart) is told again when this one lands.
    this.#onOpening = this.#onOpeningCb;
    if (this.#blackedOut) {
      this.#opened(); // nothing is recorded until the blackout ends: no base comes from this request
      return;
    }
    this.#rebase();
    this.#halt();
    this.#begin();
  }

  stopBlackout(): void {
    if (!this.#blackedOut) {
      return;
    }
    this.#blackedOut = false;
    if (this.#started) {
      if (this.#markedStart) {
        this.#mark(false); // before the restarted recorder's fresh Meta + FullSnapshot
      }
      this.#markedStart = false;
      this.#onOpening = this.#onOpeningCb; // a new opening, as for checkout()
      this.#rebase();
      this.#begin(); // a restarted recorder opens with a fresh full snapshot
    }
  }
}

/** Build the rrweb recorder capture-provider. */
export function createReplayCaptureProvider(options: ReplayCaptureProviderOptions): ReplayRecorder {
  return new ReplayCaptureProvider(options);
}
