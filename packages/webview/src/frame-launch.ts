import { BUGSEE_SDK_VERSION, neverThrow } from '@bugsee/core';
import { ObjectCreate } from '@bugsee/util';
import type { FrameCapture, FrameCaptureOptions, startFrameCapture } from './frame-capture';
import { isTopFrame } from './frame-role';
import { createListenerGuard, findRunningGuard, publishGuard, retireGuard } from './listener-guard';
import {
  type ComposerDocument,
  type ComposerWindow,
  createObscuringComposer,
} from './obscuring-composer';
import { clearShadowErrorSink, getShadowTracker, setShadowErrorSink } from './shadow-roots';
import { createToldHandlers, unnestedSink } from './unnested-sink';

// What both sub-frame scripts are: `frame.ts` (with network capture) and `frame-mask.ts` (without, #927) launch through here and
// differ only in the capture hook they hand in. Nothing here may import a capture module: the masking-only build would carry it.

/** The version of the sub-frame script, the same as the full bundle's (one release, two files). */
export const VERSION = BUGSEE_SDK_VERSION;

/** What a host passes to the sub-frame script. */
export interface BugseeWebViewFrameOptions {
  /** Told of every failure the script survives (a hostile `window.parent`, an unreadable frame relationship). */
  onError?: (error: unknown) => void;
  /**
   * NETWORK capture inside this frame (#828), baked by native at injection: no secrets, plain values, and absent means capture stays
   * off (the masking-only behaviour). It needs the declared `transport` of the native sink. Never affects masking.
   */
  capture?: FrameCaptureOptions;
  /**
   * Mask every frame inside THIS frame whose script has not reported as a whole, until it reports (#879): the option of the full bundle, forwarded to the
   * frame's composer, so a silent nested frame inside a scripted cross-origin intermediate frame is masked too. Baked by native; masking fails closed: any
   * value other than `undefined` or the boolean `false` turns it ON. Default off.
   */
  maskSilentFrames?: boolean;
}

/** The injectable seams (tests only; the page-reachable launch ({@link pageSeams}) strips them). */
export interface BugseeWebViewFrameSeams extends BugseeWebViewFrameOptions {
  window?: unknown;
  document?: unknown;
  /** Replaces the network capture starter (tests only). */
  startCapture?: typeof startFrameCapture;
}

/** The running sub-frame script. */
export interface BugseeWebViewFrame {
  /**
   * `true` when this script's masking is running in this frame; `false` in the top frame, where the full bundle owns masking.
   * It means the composer started, NOT that the parent has received the rects: a failed post to the parent is reported through
   * `onError`, and the composer posts again on its next change.
   */
  readonly active: boolean;
  /** `true` when THIS launch started network capture in this frame (native passed a valid `capture`). Masking does not depend on it. */
  readonly capturing: boolean;
  /** Stops masking in this frame (detaches every listener and observer). Safe to call twice. */
  stop(): void;
}

const INERT: BugseeWebViewFrame = Object.freeze({
  active: false,
  capturing: false,
  stop: () => undefined,
});

/** What a repeat launch gets: masking is running, and nothing in this handle can stop it. */
const RESTRICTED: BugseeWebViewFrame = Object.freeze({
  active: true,
  capturing: false,
  stop: () => undefined,
});

// One masking composer per copy of this script. A repeat launch (the global is page-reachable) is ignored and told, and gets
// a handle that cannot stop the masking: only the first caller's handle can (the same rule as the full bundle's repeat launch).
// Two copies in one realm each keep their own; they share the realm's `attachShadow` wrapper chain (see shadow-roots.ts).
let running: BugseeWebViewFrame | undefined;
/** The handlers told of a launch the running frame ignored: each once, until the frame is stopped (#878). */
const told = createToldHandlers();

function hostRead<T>(read: () => T, onError?: (error: unknown) => void): T | undefined {
  try {
    return read();
  } catch (error) {
    neverThrow(() => onError?.(error), undefined);
    return undefined;
  }
}

/**
 * The sub-frame script's launch with the seams honoured. Masking, and nothing else of the SDK: no handshake, no control
 * (a sub-frame can never receive control), no client. The frame's secure-area rects go to its PARENT by `postMessage`,
 * composed there into the top frame's `secure` message (see the composer). It is the SAME masking code the full bundle runs
 * in a sub-frame. What the script does with `capture` is the `variant`'s. NOT for page-reachable surfaces.
 */
export function launchMaskingFrame(
  seams: BugseeWebViewFrameSeams,
  { startCapture, repeatNote }: FrameVariant,
): BugseeWebViewFrame {
  if (running !== undefined) {
    if (told.tell(seams.onError)) {
      // Contained: making the sink reads built-ins the page may have replaced, and a repeat must not throw to its caller.
      neverThrow(
        () =>
          unnestedSink(seams.onError)?.(
            new Error('BugseeWebViewFrame.launch was called more than once: ignored'),
          ),
        undefined,
      );
    }
    return RESTRICTED;
  }
  getShadowTracker(); // idempotent; the IIFE entry did it at evaluation
  // The host's sink, made safe once: the composer calls it from event handlers, where a throw would reach the page.
  const onError = unnestedSink(seams.onError);
  const win = (seams.window ??
    hostRead(() => (globalThis as { window?: unknown }).window, onError)) as
    | (ComposerWindow & { top?: unknown; self?: unknown })
    | undefined;
  const doc = (seams.document ??
    (win !== undefined
      ? hostRead(() => (win as { document?: unknown }).document, onError)
      : undefined)) as ComposerDocument | undefined;
  if (win === undefined || doc === undefined || isTopFrame(win, onError)) {
    return INERT;
  }
  // Reserve the frame BEFORE any host callback can run: `setShadowErrorSink` replays buffered tracker errors into the host's
  // sink synchronously, and a sink that launches again must find the frame taken (it gets the restricted handle), not start
  // a second composer that nothing owns.
  running = RESTRICTED; // held until the real handle replaces it: a re-entrant launch is a repeat

  // A second evaluation of this script in the same window (WebKit and Android re-run a document-start script after `document.open()`): the
  // running copy is told to re-attach its window/document listeners, which the rewrite erased, and this copy starts NO network capture, so
  // fetch is wrapped once and `f` is minted once per document. It still starts its own masking: the marker is a claim by whatever sits on
  // `window` (a same-origin parent can plant one in an about:blank frame before navigating it, and a window is reused across that
  // navigation), and a claim must never be able to switch masking off. The older copy's composer and guard stay alive (nothing on `window` may retire masking, so there is no way for a newer copy to ask): a frame rewritten N times carries N+1 composers, each posting the same rects, and N+1 wrappers on `document.open`/`write` (measured in docs/design/webview-bridge.md section 10).
  const runningGuard = findRunningGuard(win);
  if (runningGuard !== undefined) {
    neverThrow(() => runningGuard.rearm(), onError);
    neverThrow(
      () =>
        onError?.(
          new Error(`BugseeWebViewFrame.launch was called again in this window${repeatNote}`),
        ),
      undefined,
    );
  }
  const guard = createListenerGuard(
    win as Parameters<typeof createListenerGuard>[0],
    doc as unknown as Parameters<typeof createListenerGuard>[1],
    onError,
  );
  guard.begin();
  let composer: ReturnType<typeof createObscuringComposer>;
  try {
    // The tracker's failures (an `attachShadow` it cannot wrap) go to the host's sink, as the full bundle's do.
    setShadowErrorSink(onError);
    composer = createObscuringComposer({
      document: doc,
      window: win,
      ...(onError !== undefined ? { onError } : {}),
      isTopFrame: false,
      ...(seams.maskSilentFrames !== undefined && seams.maskSilentFrames !== false
        ? { maskSilentFrames: true }
        : {}),
    });
  } catch (error) {
    running = undefined;
    told.reset();
    guard.dispose();
    clearShadowErrorSink(onError);
    onError?.(error);
    return INERT;
  }
  // `window.parent` is [Replaceable]: one line of page script makes the composer throw, and that must not fail the page.
  neverThrow(() => composer.start(), onError);
  // Network capture starts AFTER masking and independently of it: a `capture` that is invalid, or a start that throws, is told and leaves
  // masking exactly as it is. The script that only masks takes none (#927).
  const capture = startCapture(seams, runningGuard !== undefined, onError);
  guard.end();
  publishGuard(win, guard);
  let stopped = false;
  const frame: BugseeWebViewFrame = {
    active: true,
    capturing: capture !== undefined,
    stop(): void {
      if (stopped) {
        return;
      }
      stopped = true;
      neverThrow(() => capture?.stop(), onError);
      neverThrow(() => composer.stop(), onError);
      clearShadowErrorSink(onError);
      guard.dispose();
      retireGuard(guard);
      running = undefined; // only the running frame can be stopped for the first time
      told.reset();
    },
  };
  running = frame;
  return frame;
}

/**
 * The seams of a launch the page can reach (the `BugseeWebViewFrame.launch` global), so only `onError`, `capture` and `maskSilentFrames`
 * are read from `options` (each once, guarded): a page cannot hand it a window or document of its own and so cannot make it mask nothing.
 */
export function pageSeams(options: BugseeWebViewFrameOptions = {}): BugseeWebViewFrameSeams {
  // Only `onError`, `capture` and `maskSilentFrames` are read, each guarded: a getter or a revoked Proxy must not fail the page.
  const onError = hostRead(
    () => (options as { onError?: (error: unknown) => unknown } | null | undefined)?.onError,
  );
  // A null-prototype bag, as the full bundle's launch builds: nothing planted on `Object.prototype` (a `window` or `document`)
  // can be inherited into the seams and move the masking to another document or switch it off.
  const seams = ObjectCreate(null) as BugseeWebViewFrameSeams;
  if (onError !== undefined) {
    seams.onError = onError;
  }
  // `capture` is native's baked value, read once and guarded (a getter or a revoked Proxy reads as absent); it is validated, field by
  // field and guarded again, by `parseFrameCapture`. No other member of `options` is read.
  const capture = hostRead(
    () => (options as { capture?: FrameCaptureOptions } | null | undefined)?.capture,
    typeof onError === 'function' ? neverThrow(() => unnestedSink(onError), undefined) : undefined,
  );
  if (capture !== undefined) {
    seams.capture = capture;
  }
  // `maskSilentFrames` can only switch MORE masking on (any value but absent / `false` is on, and so is a read that THROWS: fail closed), read once.
  const ABSENT = {};
  const silent = hostRead(() => {
    const value = (options as { maskSilentFrames?: unknown } | null | undefined)?.maskSilentFrames;
    return value === undefined ? ABSENT : value;
  });
  if (silent !== ABSENT && silent !== false) {
    seams.maskSilentFrames = true;
  }
  return seams;
}

/** What a script does about `capture` once masking has started; `repeat`: an earlier copy of the script runs in this window. */
export type FrameCaptureHook = (
  seams: BugseeWebViewFrameSeams,
  repeat: boolean,
  onError: ((error: unknown) => void) | undefined,
) => Pick<FrameCapture, 'stop'> | undefined;

/** What tells the two sub-frame scripts apart. */
export interface FrameVariant {
  startCapture: FrameCaptureHook;
  /** What the second evaluation of the script in a window is told it does not do, appended to the message. */
  repeatNote: string;
}
