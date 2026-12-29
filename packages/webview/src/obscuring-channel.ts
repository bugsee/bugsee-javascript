import { JSONStringify, ObjectSetPrototypeOf } from '@bugsee/util';
import type { HostBridge } from './host-bridge';
import {
  type ComposerDocument,
  type ComposerWindow,
  createObscuringComposer,
  MAX_COMPOSED_AREAS,
} from './obscuring-composer';
import {
  collectSecureAreas,
  FAIL_CLOSED_FOCUSED_AREA,
  type MutationObserverCtor,
  type ResizeObserverCtor,
} from './obscuring-source';
import { ownOptions } from './own-options';
import { paintTrailFor } from './paint-trail';
import { encode, type SecureArea, secureMessage } from './protocol';
import { createSecureSignal } from './secure-signal';
import type { ShadowTracker } from './shadow-roots';

// The obscuring CHANNEL — the TOP frame's native I/O for obscuring. It owns
// a top-frame obscuring COMPOSER (which tracks this frame's secure rects AND folds in the rects bubbled up from
// sub-frames, mapped into document-absolute coordinates) and on every change posts a `secure` envelope so native
// can keep its whole-page mask current; it also answers native's SYNCHRONOUS pull (`__bugsee_bridge.snapshot()`,
// called at frame-capture time) with the serialized rects, and the `snapshot` control COMMAND by re-posting them.
// Declaring the `obscuring` capability tells native this SDK contributes rects; native ADDS them to its own
// mask and never stands that mask down for the claim — so this channel is what makes the advanced SDK
// carry its own weight on masking, not what licenses native to stop. Time/seq frame mirrors the
// report path (Date.now / performance.now / performance.timeOrigin), seq shared so it orders with the stream.

export interface ObscuringChannel {
  /** Begin change-tracking; a secure post is emitted on every change. */
  start(): void;
  /** Stop tracking + detach. */
  stop(): void;
  /** Post the current secure-area rects (the native `snapshot` control command path). */
  emit(): void;
  /** The serialized current rects, returned synchronously to native via `__bugsee_bridge.snapshot()`.
   *  NEVER throws — an exception here would surface inside native's `evaluateJavascript` at frame-capture
   *  time — and on the advanced path this is the ONLY in-WebView mask source, so a throw here masks nothing. */
  snapshot(): string;
  /**
   * Whether obscuring can actually collect rects right now.
   *
   * Gates the `obscuring` capability in the hello: declaring it tells native this SDK supplies the rects, and
   * the protocol has no way to retract the claim afterwards. On a page where collection already fails, not declaring it leaves native's legacy masking in
   * place — which is the fail-closed answer.
   */
  probe(): boolean;
}

export interface ObscuringChannelOptions {
  /** The JS→native channel. */
  bridge: HostBridge;
  /** The DOM document the secure areas (+ child `<iframe>`s) are read from. */
  document: ComposerDocument;
  /** Mask every frame that has not reported as a whole (a copy evaluated into a page whose frames loaded earlier). Default off. */
  maskSilentFrames?: boolean;
  /**
   * Native takes a `secure` message only as "something changed" and reads the areas with `snapshot()`: while one is unanswered, send no
   * further one (#962). Default off: every change is posted.
   */
  skipWhileSignalled?: boolean;
  /** Window for scroll/resize/orientation + cross-frame bubbles (optional — focus/blur still work without). */
  window?: ComposerWindow;
  /** Monotonic-sequence source, SHARED with the capture store + report path. */
  seq: () => number;
  /** Wall-clock ms source. Default `Date.now`. */
  wallNow?: () => number;
  /** `performance.now()` source. Default the ambient `performance`. */
  now?: () => number;
  /** `performance.timeOrigin`. Default the ambient `performance`. */
  timeOrigin?: number;
  /** MutationObserver constructor; injectable for tests. Default `globalThis.MutationObserver`. */
  mutationObserver?: MutationObserverCtor;
  /** ResizeObserver constructor / shadow tracker; injectable for tests. */
  resizeObserver?: ResizeObserverCtor;
  shadow?: ShadowTracker;
  /** Where an obscuring failure is reported. Without it the fail-closed downgrade is silent. */
  onError?: (error: unknown) => void;
}

/**
 * The rects as JSON, one prototype-less object at a time: `JSON.stringify(areas)` asks `Array.prototype` and `Object.prototype` for a
 * `toJSON`, and one the page (or an old library) put there would decide what native masks (#878).
 */
const serializeAreas = (areas: readonly SecureArea[]): string => {
  let out = '[';
  for (let i = 0; i < areas.length; i += 1) {
    const area = ObjectSetPrototypeOf({ ...areas[i] }, null) as SecureArea;
    out += `${i === 0 ? '' : ','}${JSONStringify(area)}`;
  }
  return `${out}]`;
};

/** Build the obscuring channel that streams secure-area rects to native. */
export function createObscuringChannel(opts: ObscuringChannelOptions): ObscuringChannel {
  // A null-prototype copy: this object holds the host bridge, and a read of a member it lacks would walk into `Object.prototype`, whose page-planted getter would run with `this` = it, and with it
  // `bridge.post` (stamped with the capture nonce) (#859).
  const options = ownOptions(opts) as ObscuringChannelOptions;
  const { bridge, seq } = options;
  const wallNow = options.wallNow ?? ((): number => Date.now());
  // The ambient `performance` is a host global: reading it can throw (hostile getter) or find nothing, and this
  // runs inside launch(). Without it the clock degrades to the wall clock and the origin to 0.
  // `now` and `timeOrigin` are posted as a PAIR (native computes timeOrigin + mono), so they degrade as ONE unit:
  // without both a usable `now()` and a numeric `timeOrigin`, the wall clock is used with an origin of 0.
  const ambient = ((): { now: () => number; timeOrigin: number } | undefined => {
    try {
      const p = (globalThis as { performance?: { now?: () => number; timeOrigin?: number } })
        .performance;
      return p !== undefined && typeof p.now === 'function' && typeof p.timeOrigin === 'number'
        ? { now: () => (p.now as () => number)(), timeOrigin: p.timeOrigin }
        : undefined;
    } catch {
      return undefined;
    }
  })();
  // The pair is chosen as a UNIT: the injected one only when BOTH halves were injected, else the ambient pair,
  // else the wall clock with origin 0 (an injected half is never mixed with a different epoch).
  const { now, timeOrigin } =
    options.now !== undefined && options.timeOrigin !== undefined
      ? { now: options.now, timeOrigin: options.timeOrigin }
      : (ambient ?? { now: (): number => Date.now(), timeOrigin: 0 });

  const signal =
    options.skipWhileSignalled === true
      ? createSecureSignal(() => guard(() => composer.refresh(true), undefined), options.wallNow)
      : undefined;
  const post = (areas: readonly SecureArea[]): void => {
    bridge.post(
      encode(
        secureMessage({
          seq: seq(),
          timestamp: wallNow(),
          mono: now(),
          timeOrigin,
          payload: serializeAreas(areas),
        }),
      ),
    );
    // `HostBridge.post` reports a failed send instead of throwing: that one is a lost signal, which the re-signals cover
    signal?.sent();
  };

  // The TOP-frame composer: own areas + sub-frame bubbles → document-absolute → posted via `post`.
  // Null-prototype: the composer reads `mutationObserver`/`resizeObserver` lazily (when a child frame attaches, page-driven), and a read of a key this literal lacks would walk into
  // `Object.prototype` and run a page getter with `this` = it, holding `onCompose` (a post stamped with the capture nonce) (#859).
  const composer = createObscuringComposer(
    ownOptions({
      document: options.document,
      ...(options.window !== undefined ? { window: options.window } : {}),
      isTopFrame: true,
      ...(options.maskSilentFrames === true ? { maskSilentFrames: true } : {}),
      onCompose: post,
      paintTrail: paintTrailFor(options.window, options.document, MAX_COMPOSED_AREAS),
      ...(signal !== undefined ? { signal } : {}),
      ...(options.mutationObserver !== undefined
        ? { mutationObserver: options.mutationObserver }
        : {}),
      ...(options.resizeObserver !== undefined ? { resizeObserver: options.resizeObserver } : {}),
      ...(options.shadow !== undefined ? { shadow: options.shadow } : {}),
      ...(options.onError !== undefined ? { onError: options.onError } : {}),
    }) as Parameters<typeof createObscuringComposer>[0],
  );

  // Every method here is a boundary the host (or native) calls directly, so none may throw outward. The
  // composer already fails closed on collection; this guards the remaining surface — serialization, and the
  // start/stop/emit lifecycle — so an obscuring fault can never become an application-visible exception.
  //
  // The `snapshot` guard is deliberate defense-in-depth and is NOT observable from a test: the composer
  // beneath it already answers a failure with the fail-closed rect, and serializing a rect array
  // cannot throw. It stays because this is the one function whose exception would land inside native's
  // `evaluateJavascript` at frame-capture time — a mutation removing it surviving is expected, not a gap.
  const guard = <T>(fn: () => T, fallback: T): T => {
    try {
      return fn();
    } catch (error) {
      options.onError?.(error);
      return fallback;
    }
  };

  const emit = (): void => guard(() => composer.refresh(), undefined);
  // a page restored from the back/forward cache: native may hold another page's areas, and a signal that was out is void
  const onShow = (event: unknown): void => {
    const e = event as { persisted?: unknown; isTrusted?: unknown } | undefined;
    if (e?.persisted === true && e.isTrusted !== false) {
      emit();
    }
  };
  const listen = (add: boolean): void => {
    if (signal === undefined) {
      return;
    }
    const win = options.window;
    win?.[add ? 'addEventListener' : 'removeEventListener']('pageshow', onShow);
  };

  return {
    start: () => {
      guard(() => composer.start(), undefined);
      guard(() => listen(true), undefined);
    },
    stop: () => {
      signal?.pulled();
      guard(() => listen(false), undefined);
      guard(() => composer.stop(), undefined);
    },
    emit, // the native `snapshot` command re-posts rects
    snapshot: () =>
      guard(() => serializeAreas(composer.snapshot()), serializeAreas([FAIL_CLOSED_FOCUSED_AREA])),
    probe: () =>
      guard(() => {
        collectSecureAreas(
          options.document,
          {
            onError: (error) => {
              throw error; // surface it here so `guard` answers false rather than swallowing it
            },
          },
          options.shadow,
        );
        return true;
      }, false),
  };
}
