import { guardedSink } from '@bugsee/util';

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

/** A write-only channel: post a wire string. Never throws. */
export interface FrameSink {
  post(raw: string): void;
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
  onError?: (error: unknown) => void;
}): FrameSink {
  const global = opts.global as FrameGlobal | undefined;
  const maxBuffer = opts.maxBuffer ?? FRAME_SINK_RING;
  const onError = guardedSink(opts.onError);
  const ring: string[] = [];
  let pinned: ((raw: string) => void) | undefined;
  let reportedProbeError = false;

  const find = (): ((raw: string) => void) | undefined => {
    try {
      if (opts.transport === 'android') {
        const object = global?.BugseeFrame;
        return typeof object?.postMessage === 'function'
          ? object.postMessage.bind(object)
          : undefined;
      }
      const handler = global?.webkit?.messageHandlers?.BugseeFrame;
      return typeof handler?.postMessage === 'function'
        ? handler.postMessage.bind(handler)
        : undefined;
    } catch (error) {
      // One report per sink: the page can make this getter throw on every post.
      if (!reportedProbeError) {
        reportedProbeError = true;
        onError?.(error);
      }
      return undefined;
    }
  };

  const send = (sink: (raw: string) => void, raw: string): void => {
    try {
      sink(raw);
    } catch (error) {
      onError?.(error);
    }
  };

  return {
    post(raw: string): void {
      pinned ??= find();
      if (pinned === undefined) {
        ring.push(raw);
        if (ring.length > maxBuffer) {
          ring.shift();
        }
        return;
      }
      while (ring.length > 0) {
        send(pinned, ring.shift() as string);
      }
      send(pinned, raw);
    },
  };
}
