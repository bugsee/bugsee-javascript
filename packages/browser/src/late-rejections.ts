import { type BreadcrumbInput, neverThrow } from '@bugsee/core';
import { type EarlyErrorBuffer, hasZoneJs } from './early-errors';
import { createLateRejectionRegistry } from './late-rejection-registry';

// The late-catch handling of the window `unhandledrejection` provider (`rejectionhandled`), kept out of the provider class and built by
// `@bugsee/browser`'s launch, so the WebView and Web Worker bundles that share the provider carry none of it.

/** The window surface this needs (structurally the provider's `WindowEvents`). */
interface WindowEvents {
  addEventListener(type: string, listener: (event: Event) => void): void;
  removeEventListener(type: string, listener: (event: Event) => void): void;
}

/** What the provider calls through, all optional-chained: nothing here when the handling is not built. */
export interface LateRejections {
  /** Before the early replay: learn which rejections the page already caught, and listen for later catches. */
  start(): void;
  /** After the early replay: forget the early catches. */
  replayDone(): void;
  /** Whether a buffered early `unhandledrejection` is still to be reported (not if the page caught it before the providers started). */
  shouldReplay(event: Event): boolean;
  /** A rejection was just reported: remember it for a later catch. */
  reported(promise: unknown): void;
  /** Stop listening and forget everything. */
  stop(): void;
}

/**
 * Not built on a zone.js page (`undefined`): measured in real Chromium and WebKit with zone.js 0.16.3 in its wrapping mode, a registered
 * `rejectionhandled` listener makes the page deliver an unhandled rejection a further time (see `hasZoneJs`).
 */
export function createLateRejections(
  win: WindowEvents,
  early: EarlyErrorBuffer | undefined,
  onHandled: (breadcrumb: BreadcrumbInput) => void,
  now: () => number,
): LateRejections | undefined {
  if (hasZoneJs(win)) {
    return undefined;
  }
  const registry = createLateRejectionRegistry(now);
  let caughtEarly: WeakSet<object> | undefined;
  // Contained like the provider's own listener: it runs when the page attaches a handler, and must never throw into the page.
  const listener = (event: Event): void => {
    neverThrow(() => {
      const crumb = registry.handled((event as PromiseRejectionEvent).promise);
      if (crumb !== undefined) {
        onHandled(crumb);
      }
    });
  };
  return {
    start() {
      caughtEarly = new WeakSet<object>();
      for (const event of early?.take('rejectionhandled') ?? []) {
        neverThrow(() => {
          const promise = (event as PromiseRejectionEvent).promise;
          if (typeof promise === 'object' && promise !== null) {
            caughtEarly?.add(promise);
          }
        });
      }
      win.addEventListener('rejectionhandled', listener);
    },
    replayDone() {
      caughtEarly = undefined; // only the replay reads it
    },
    shouldReplay(event) {
      try {
        const promise = (event as PromiseRejectionEvent).promise;
        return !(typeof promise === 'object' && promise !== null && caughtEarly?.has(promise));
      } catch {
        return true; // a hostile `promise` getter must not cost the report
      }
    },
    reported(promise) {
      registry.register(promise);
    },
    stop() {
      caughtEarly = undefined;
      win.removeEventListener('rejectionhandled', listener);
      registry.clear();
    },
  };
}
