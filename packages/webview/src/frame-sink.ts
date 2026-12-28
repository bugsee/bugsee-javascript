import { neverThrow } from '@bugsee/core';
import { guardedSink, NumberIsFinite } from '@bugsee/util';
import { bindSink } from './pinned-bind';
import { createSlotList } from './slot-list';
import { droppedNow } from './unnested-sink';

// The JS-to-native channel of a SUB-FRAME's capture rows (#828): the `BugseeFrame` sink, never `BugseeBridge`.
//
// One-way by contract: nothing here waits for, expects or reacts to an acknowledgement, and silence is never an error (Android keeps
// one listener per WebView and a frame may keep posting while the SDK is stopped: native just drops the rows).
//
// Like the top bridge (host-bridge.ts) the sink is DECLARED, never probed (the name a platform does not use stays page-writable), and
// PINNED once found (a page that swaps `window.BugseeFrame` afterwards reroutes nothing). Unlike it, no nonce is stamped: a frame is
// never given one, and native authenticates a frame row by the platform's frame info instead.

/** Which native sink exists: an iOS `WKScriptMessageHandler` or an Android `WebMessageListener` object. */
export type FrameSinkTransport = 'webkit' | 'android';

/** Rows held while the native object is not attached yet (Android injects it around document start; order is verified natively). */
export const FRAME_SINK_RING = 64;

const RETRY_MS = 250;

/**
 * A buffered row older than this when the sink appears is DROPPED, not sent: native discards a frame row whose `ts` is more than 5 s old
 * (except `resource` rows), and a row is posted at the moment it is captured, so its age is its time in the ring. 4 s leaves a 1 s
 * margin for the post itself.
 */
export const FRAME_RING_MAX_AGE_MS = 4000;
const RETRY_LIMIT = 40;

/** A write-only channel: post a wire string. Never throws. */
export interface FrameSink {
  post(raw: string): void;
  /** `true` once the native object exists (rows then go out at once instead of waiting in the bounded ring). */
  attached(): boolean;
}

interface FrameGlobal {
  BugseeFrame?: { postMessage?: (raw: string) => void };
  webkit?: { messageHandlers?: { BugseeFrame?: { postMessage?: (raw: string) => void } } };
}

/** Build the frame sink over `global` (the realm's global; injectable for tests) for the DECLARED transport. */
export function createFrameSink(opts: {
  global: unknown;
  transport: FrameSinkTransport;
  maxBuffer?: number;
  /** Clock for the age of buffered rows (tests); `Date.now` by default. */
  now?: () => number;
  /** Timer seam for the late-attach retry (tests); the realm's `setTimeout` by default. */
  setTimeout?: (fn: () => void, ms: number) => unknown;
  onError?: (error: unknown) => void;
}): FrameSink {
  const global = opts.global as FrameGlobal | undefined;
  const maxBuffer = opts.maxBuffer ?? FRAME_SINK_RING;
  const onError = guardedSink(opts.onError);
  // Held rows live in a list the page cannot reach (no `Array.prototype` setter, species or patched method sees them: #859).
  const ring = createSlotList<{ raw: string; at: number }>();
  const clock = opts.now ?? ((): number => Date.now());
  let armed = false;
  let pinned: ((raw: string) => void) | undefined;
  let reported = false;
  // One report per sink, whether the look-up or the post throws: the page or a removed native listener can make either throw every time.
  const report = (error: unknown): void => {
    // A report that would be dropped (`onError` is running) does not use up the one of the sink.
    if (!reported && !droppedNow(onError)) {
      reported = true;
      onError?.(error);
    }
  };

  const find = (): ((raw: string) => void) | undefined => {
    try {
      if (opts.transport === 'android') {
        const object = global?.BugseeFrame;
        return typeof object?.postMessage === 'function'
          ? bindSink(object.postMessage, object)
          : undefined;
      }
      const handler = global?.webkit?.messageHandlers?.BugseeFrame;
      return typeof handler?.postMessage === 'function'
        ? bindSink(handler.postMessage, handler)
        : undefined;
    } catch (error) {
      report(error);
      return undefined;
    }
  };

  const send = (sink: (raw: string) => void, raw: string): void => {
    try {
      sink(raw);
    } catch (error) {
      report(error);
    }
  };

  const drain = (sink: (raw: string) => void): void => {
    while (ring.length > 0) {
      const row = ring.removeAt(0);
      // A clock the page broke (it throws, or gives no finite number, then or now) makes the age unknown: the row is sent, and nothing is
      // thrown out of a timer or a page event.
      const at = neverThrow(clock) as number;
      if (!(NumberIsFinite(at) && NumberIsFinite(row.at) && at - row.at > FRAME_RING_MAX_AGE_MS)) {
        send(sink, row.raw); // an older row is dropped: native would discard it, and a stale row must not look current
      }
    }
  };
  const realm = global as { setTimeout?: (fn: () => void, ms: number) => unknown } | undefined;
  const timer =
    opts.setTimeout ??
    (typeof realm?.setTimeout === 'function'
      ? (fn: () => void, ms: number): unknown => {
          // the page owns `setTimeout`: read it fresh, and never let a hostile replacement throw out of the SDK
          try {
            return realm.setTimeout?.(fn, ms);
          } catch (error) {
            onError?.(error);
            return false; // the timer could not be set: the caller must not believe one is pending
          }
        }
      : undefined);
  let retries = 0;
  // Rows buffered before the object exists are delivered when it appears, even if the frame never posts again (a frame that only
  // fetches at load). Bounded and quiet: giving up is not an error (the sink is one-way, silence means nothing).
  const retry = (): void => {
    pinned ??= find();
    armed = false; // only now: a row posted from inside `onError` during the look-up must not start a second chain
    if (pinned !== undefined) {
      drain(pinned);
      return;
    }
    if (retries++ < RETRY_LIMIT && typeof timer === 'function') {
      armed = timer(retry, RETRY_MS) !== false;
    } else {
      // The round ended with no object: the held rows go (native may have taken its listener away). A later row starts a new round.
      // With no timer, or one that throws, no round ends and the rows wait for the next post. A page `setTimeout` that calls at once
      // ends the round inside that post, which drops the row there and then.
      while (ring.length > 0) {
        ring.removeAt(0);
      }
    }
  };

  // Pinned EAGERLY (at construction, i.e. launch at document start, before page scripts) when the object already exists.
  pinned = find();

  return {
    attached(): boolean {
      pinned ??= find();
      return pinned !== undefined;
    },
    post(raw: string): void {
      pinned ??= find();
      if (pinned === undefined) {
        const at = neverThrow(clock) as number; // a throwing clock costs the age, not the row
        ring.push({ raw, at });
        if (ring.length > maxBuffer) {
          ring.removeAt(0);
        }
        if (!armed && typeof timer === 'function') {
          retries = 0;
          armed = timer(retry, RETRY_MS) !== false;
        }
        return;
      }
      drain(pinned);
      send(pinned, raw);
    },
  };
}
