import {
  ObjectDefineProperty,
  ObjectSetPrototypeOf,
  ReflectApply,
  StringPrototypeCharCodeAt,
} from '@bugsee/util';
import { droppedNow } from './unnested-sink';

// The late transport for a top frame whose page was already loaded when the SDK was injected (#840, Android).
//
// `addJavascriptInterface` / `addWebMessageListener` only take effect at the NEXT page load, so on such a page there is no sink and every row
// waits in the pending ring (pending-ring.ts). Native PULLS them: `__bugsee_bridge.drain(controlNonce, maxChars)` over `evaluateJavascript`, on a slow poll,
// plus a DOORBELL so a busy page is drained fast. The doorbell is a MessagePort native hands over with a window `message` whose data is a
// one-time token; the port carries nothing but the string `"1"` (a page listener registered first can see that message and race to send its own
// port, so rows, the capture nonce and every secret NEVER travel over it, and a hijacked or blocked doorbell costs latency only).
//
// Limits, stated: on this path the page ran first, so pinned built-ins may already be tampered with, and a page can plant a fake
// `__bugsee_bridge`. `isTrusted` is true for page-posted events too, so the origin/source test below is a filter, not security.

/** What a MessagePort exposes to the doorbell. */
export interface DoorbellPort {
  postMessage(message: unknown): void;
}

/** Per-global state: the adopted doorbell port survives `stop()` and a relaunch (one handshake per page). */
export interface LatePortState {
  port?: DoorbellPort;
  /** True once a port was accepted: adoption never happens twice. */
  adopted: boolean;
}

/** Pinned at module load, before page script can replace `MessagePort.prototype.postMessage`. */
const pinnedPortPost: ((this: unknown, message: unknown) => void) | undefined = (() => {
  try {
    const ctor = (globalThis as { MessagePort?: { prototype?: { postMessage?: unknown } } })
      .MessagePort;
    const post = ctor?.prototype?.postMessage;
    return typeof post === 'function'
      ? (post as (this: unknown, message: unknown) => void)
      : undefined;
    /* v8 ignore start -- a throwing `MessagePort` getter at module load: defensive only (the realm is not hostile before page script runs) */
  } catch {
    return undefined;
  }
  /* v8 ignore stop */
})();

/** Ring the doorbell: the string `"1"` on the adopted port, never anything else. Never throws. */
export function ringDoorbell(
  state: LatePortState,
  post: ((this: unknown, message: unknown) => void) | undefined = pinnedPortPost,
): void {
  const port = state.port;
  if (port === undefined || post === undefined) {
    return;
  }
  try {
    ReflectApply(post, port, ['1']);
  } catch {
    // a closed or hostile port: the poll still delivers
  }
}

/**
 * Constant-time string comparison (equal length is not secret: the token's length is fixed). Every character is compared whatever the earlier ones were, through the
 * `charCodeAt` pinned at load (a page that replaces `String.prototype.charCodeAt` afterwards must not receive the secret as `this`).
 */
export function sameToken(given: unknown, token: string): boolean {
  if (typeof given !== 'string' || given.length !== token.length) {
    return false;
  }
  let difference = 0;
  for (let i = 0; i < token.length; i += 1) {
    difference |=
      (ReflectApply(StringPrototypeCharCodeAt, given, [i]) as number) ^
      (ReflectApply(StringPrototypeCharCodeAt, token, [i]) as number);
  }
  return difference === 0;
}

interface MessageTarget {
  addEventListener?(type: string, listener: (event: unknown) => void, capture?: boolean): void;
  removeEventListener?(type: string, listener: (event: unknown) => void, capture?: boolean): void;
}

/** Reported once per launch when an event carried the token but failed the filter. */
export interface LatePortRejected {
  readonly kind: 'late_port_rejected';
  readonly reason: 'origin' | 'source' | 'port';
}

/**
 * Listen for native's handshake: a window `message` whose data is exactly `token`. The FIRST event that carries the token AND passes the
 * filter (`origin === ""`, `source === null`, one port) is adopted; the listener is then removed and the token is worthless. Events that do
 * not carry the token are ordinary page traffic and are ignored silently.
 *
 * @returns a function that removes the listener (a stop before adoption).
 */
export function listenForLatePort(opts: {
  global: unknown;
  token: string;
  state: LatePortState;
  /** Called once, right after adoption (the launcher rings the doorbell at once if rows are held). */
  onAdopted: () => void;
  onError?: (error: unknown) => void;
}): () => void {
  const target = opts.global as MessageTarget | undefined;
  let reported = false;
  let removed = false;
  const reject = (reason: LatePortRejected['reason']): void => {
    // A report that would be dropped (`onError` is running) does not use up the one of the launch.
    if (!reported && !droppedNow(opts.onError)) {
      reported = true;
      try {
        opts.onError?.({ kind: 'late_port_rejected', reason } satisfies LatePortRejected);
      } catch {
        // the host's handler failed
      }
    }
  };
  const handler = (event: unknown): void => {
    try {
      const message = event as {
        data?: unknown;
        origin?: unknown;
        source?: unknown;
        ports?: ArrayLike<unknown>;
      };
      if (opts.state.adopted || !sameToken(message.data, opts.token)) {
        return;
      }
      if (message.origin !== '') {
        reject('origin');
        return;
      }
      if (message.source !== null) {
        reject('source');
        return;
      }
      const port = message.ports?.[0];
      if (typeof port !== 'object' || port === null) {
        reject('port');
        return;
      }
      // defined, not assigned: an assignment to a member that is not there yet would run a setter a page planted on `Object.prototype`, and hand it the port
      ObjectDefineProperty(
        opts.state,
        'port',
        ObjectSetPrototypeOf(
          { value: port, writable: true, enumerable: true, configurable: true },
          null,
        ),
      );
      opts.state.adopted = true;
      stop();
      try {
        (event as { stopImmediatePropagation?: () => void }).stopImmediatePropagation?.(); // listeners after ours need not see the token or the port
      } catch {
        // a hostile event object: adoption stands
      }
      opts.onAdopted();
    } catch {
      // a hostile event object: not adopted
    }
  };
  const stop = (): void => {
    if (removed) {
      return;
    }
    removed = true;
    try {
      target?.removeEventListener?.('message', handler, true);
    } catch {
      // nothing to remove
    }
  };
  if (!opts.state.adopted) {
    try {
      // Capture phase: at the window, a capture listener runs before bubble listeners a page registered.
      target?.addEventListener?.('message', handler, true);
    } catch (error) {
      try {
        opts.onError?.(error);
      } catch {
        // the host's handler failed
      }
    }
  }
  return stop;
}
