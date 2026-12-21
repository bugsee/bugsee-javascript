// Window `error` / `unhandledrejection` events that fire between the synchronous start of `launch()` and the
// moment the real detection providers subscribe. `launch()` is async (device id, storage, collector
// handshake), so a page that throws straight after an un-awaited `launch(token)` - a top-level throw in the
// bundle, a first render, a hydration error - raised an event nobody listened to, and it was lost without a
// trace. This buffer is installed SYNCHRONOUSLY by `launchCore` (before its first await), holds the raw
// events (bounded), and hands them to the providers when they start; it is then released.

/** The window surface this needs (structurally the detection providers' `WindowEvents`; restated so the two
 *  modules do not import each other). */
interface WindowEvents {
  addEventListener(type: string, listener: (event: Event) => void): void;
  removeEventListener(type: string, listener: (event: Event) => void): void;
}

type EarlyType = 'error' | 'unhandledrejection' | 'rejectionhandled';

const TYPES: readonly EarlyType[] = ['error', 'unhandledrejection', 'rejectionhandled'];

/** The most events held per type: a burst this large is a loop, and the first ones carry the cause. */
export const MAX_EARLY_EVENTS = 20;

export interface EarlyErrorBuffer {
  /** Remove and return the held events of `type` (oldest first). */
  take(type: EarlyType): Event[];
  /** Stop listening and drop everything held. Idempotent. */
  release(): void;
}

/**
 * Whether zone.js is loaded in `win`. A page with zone.js must not get a `rejectionhandled` listener from the SDK: measured in real
 * Chromium and WebKit with zone.js 0.16.3 in its wrapping mode, merely having one registered makes the page deliver an unhandled rejection
 * a further time (a third report of one primitive rejection). The late-catch handling therefore steps aside where zone.js is present.
 */
export function hasZoneJs(win: object | undefined): boolean {
  try {
    // A function: a named element (`<div id="Zone">`) is also exposed as `window.Zone`, and is not zone.js.
    return typeof (win as { Zone?: unknown } | undefined)?.Zone === 'function';
  } catch {
    return false; // a window whose property read throws (cross-origin) is not one we can ask
  }
}

/** Start buffering on `win`. A window without an event surface (SSR, a worker) yields an inert buffer. */
export function bufferEarlyWindowErrors(win: Partial<WindowEvents> | undefined): EarlyErrorBuffer {
  const held = new Map<EarlyType, Event[]>(TYPES.map((type) => [type, []]));
  const listeners = new Map<EarlyType, (event: Event) => void>();
  let released = false;
  let target: WindowEvents | undefined;
  try {
    // Inside the guard: reading a property of a window can itself throw (a cross-origin WindowProxy).
    target = win?.addEventListener !== undefined ? (win as WindowEvents) : undefined;
    const zone = hasZoneJs(win);
    for (const type of TYPES) {
      if (zone && type === 'rejectionhandled') {
        continue; // see hasZoneJs
      }
      const listener = (event: Event): void => {
        const events = held.get(type) as Event[];
        if (events.length < MAX_EARLY_EVENTS) {
          events.push(event);
        }
      };
      target?.addEventListener(type, listener);
      if (target !== undefined) {
        listeners.set(type, listener);
      }
    }
  } catch {
    // A window whose listener surface throws is simply not buffered.
  }
  return {
    take(type) {
      const events = held.get(type) as Event[];
      held.set(type, []);
      return events;
    },
    release() {
      if (released) {
        return;
      }
      released = true;
      for (const [type, listener] of listeners) {
        try {
          target?.removeEventListener(type, listener);
        } catch {
          // Nothing left to undo on a window that cannot be reached.
        }
      }
      listeners.clear();
      for (const type of TYPES) {
        held.set(type, []);
      }
    },
  };
}
