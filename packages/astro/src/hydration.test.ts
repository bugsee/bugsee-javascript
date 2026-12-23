import type { Bugsee } from '@bugsee/bugsee';
import { setCarrierClient } from '@bugsee/core';
import { describe, expect, it, vi } from 'vitest';
import {
  flushQueuedAstroHydrationErrors,
  holdAstroHydrationWindow,
  listenForAstroHydrationErrors,
  stopListeningForAstroHydrationErrors,
  updateAstroHydrationOptions,
} from './hydration';

/** The runtime's process, structurally: only what a test listening for an unhandled rejection needs (no Node types here). */
type UnhandledHost = {
  on(event: 'unhandledRejection', listener: (reason: unknown) => void): void;
  off(event: 'unhandledRejection', listener: (reason: unknown) => void): void;
};

const clientWith = (logException = vi.fn(() => Promise.resolve(undefined))) =>
  ({ logException }) as unknown as Bugsee;
const hydrationError = (error: unknown, cancelable = true): Event =>
  new CustomEvent('astro:hydration-error', { detail: { error }, cancelable, bubbles: true });

describe('listenForAstroHydrationErrors', () => {
  it('reports the error carried by astro:hydration-error, once per event, without cancelling the event', () => {
    const target = new EventTarget();
    const logException = vi.fn(() => Promise.resolve(undefined));
    listenForAstroHydrationErrors({ target, getClient: () => clientWith(logException) });
    const error = new Error('island failed');
    const event = hydrationError(error);
    target.dispatchEvent(event);
    expect(logException).toHaveBeenCalledTimes(1);
    const [reported, options] = logException.mock.calls[0] as unknown as [
      unknown,
      { labels?: string[]; mechanism?: string; unhandled?: boolean },
    ];
    expect(reported).toBe(error); // the SAME object: instance dedupe and the async-origin lookup both key on it
    expect(options.labels).toContain('astro.hydration');
    expect(options.mechanism).toBe('astro.hydration');
    expect(options.unhandled).toBe(true);
    expect(event.defaultPrevented).toBe(false); // Astro's own console.error still happens
  });

  it('ignores an event without an error, and does nothing when no client is launched', () => {
    const target = new EventTarget();
    const logException = vi.fn(() => Promise.resolve(undefined));
    listenForAstroHydrationErrors({ target, getClient: () => clientWith(logException) });
    target.dispatchEvent(new CustomEvent('astro:hydration-error', { detail: {} }));
    target.dispatchEvent(new CustomEvent('astro:hydration-error'));
    expect(logException).not.toHaveBeenCalled();

    const noClient = new EventTarget();
    listenForAstroHydrationErrors({ target: noClient, getClient: () => undefined });
    expect(() => noClient.dispatchEvent(hydrationError(new Error('x')))).not.toThrow();
  });

  // Round 22: `event.detail.error` was read unguarded inside the page's event dispatch: an unreadable detail (a throwing
  // getter, a revoked Proxy) threw out of the listener (into the page's error handler). It is told to onError, nothing reported.
  it('an event whose detail cannot be read is told to onError, never thrown', () => {
    let listener: ((event: Event) => void) | undefined;
    const target = {
      addEventListener: (_type: string, l: (event: Event) => void) => {
        listener = l;
      },
      removeEventListener: () => undefined,
    } as unknown as EventTarget;
    const logException = vi.fn(() => Promise.resolve(undefined));
    const onError = vi.fn();
    listenForAstroHydrationErrors({ target, getClient: () => clientWith(logException), onError });
    const throwingDetail = Object.defineProperty({}, 'detail', {
      get() {
        throw new Error('detail getter');
      },
    });
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();
    expect(() => listener?.(throwingDetail as Event)).not.toThrow();
    expect(() => listener?.({ detail: revocable.proxy } as unknown as Event)).not.toThrow();
    expect(logException).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(2);
    expect((onError.mock.calls[0] as unknown as [Error])[0].message).toBe('detail getter');
  });

  it('never throws into the page when reporting fails, and tells onError', () => {
    const target = new EventTarget();
    const onError = vi.fn();
    const boom = vi.fn(() => {
      throw new Error('sdk down');
    });
    listenForAstroHydrationErrors({ target, getClient: () => clientWith(boom as never), onError });
    expect(() => target.dispatchEvent(hydrationError(new Error('x')))).not.toThrow();
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('is idempotent per target (a repeated launch does not report twice) and stops on request', () => {
    const target = new EventTarget();
    const logException = vi.fn(() => Promise.resolve(undefined));
    const options = { target, getClient: () => clientWith(logException) };
    const stop = listenForAstroHydrationErrors(options);
    listenForAstroHydrationErrors(options);
    target.dispatchEvent(hydrationError(new Error('a')));
    expect(logException).toHaveBeenCalledTimes(1);
    stop();
    target.dispatchEvent(hydrationError(new Error('b')));
    expect(logException).toHaveBeenCalledTimes(1);
    // and a stopped listener can be installed again
    listenForAstroHydrationErrors(options);
    target.dispatchEvent(hydrationError(new Error('c')));
    expect(logException).toHaveBeenCalledTimes(2);
  });

  it('is a no-op without a document (server render)', () => {
    const stop = listenForAstroHydrationErrors({ target: undefined });
    expect(() => stop()).not.toThrow();
  });

  it('defaults to the page document and to the process client (none launched here: nothing to report, nothing thrown)', () => {
    const document = new EventTarget();
    (globalThis as { document?: unknown }).document = document;
    try {
      const stop = listenForAstroHydrationErrors();
      expect(() => document.dispatchEvent(hydrationError(new Error('x')))).not.toThrow();
      stop();
    } finally {
      (globalThis as { document?: unknown }).document = undefined;
    }
  });

  // The listener is attached BEFORE launch() resolves (the carrier client is set after an async device-id read), so an island error
  // dispatched in that window must not be dropped.
  it('queues an error that arrives before the client exists, and reports it on flush', () => {
    const target = new EventTarget();
    const logException = vi.fn(() => Promise.resolve(undefined));
    let client: Bugsee | undefined;
    const options = { target, getClient: () => client };
    listenForAstroHydrationErrors(options);
    const early = new Error('during launch');
    target.dispatchEvent(hydrationError(early));
    expect(logException).not.toHaveBeenCalled();
    client = clientWith(logException);
    flushQueuedAstroHydrationErrors(options);
    expect(logException).toHaveBeenCalledTimes(1);
    expect((logException.mock.calls[0] as unknown as [unknown])[0]).toBe(early);
    flushQueuedAstroHydrationErrors(options); // the queue is emptied: nothing is reported twice
    expect(logException).toHaveBeenCalledTimes(1);
  });

  it('keeps the queue bounded (the newest errors survive)', () => {
    const target = new EventTarget();
    const logException = vi.fn(() => Promise.resolve(undefined));
    let client: Bugsee | undefined;
    const options = { target, getClient: () => client };
    listenForAstroHydrationErrors(options);
    for (let i = 0; i < 25; i += 1) {
      target.dispatchEvent(hydrationError(new Error(`e${i}`)));
    }
    client = clientWith(logException);
    flushQueuedAstroHydrationErrors(options);
    const reported = logException.mock.calls.map((c) => (c as unknown as [Error])[0].message);
    expect(reported).toHaveLength(20);
    expect(reported[0]).toBe('e5');
    expect(reported[19]).toBe('e24');
  });

  it('a later registration (relaunch) replaces the onError the listener uses; flush with nothing queued or no document is a no-op', () => {
    const target = new EventTarget();
    const first = vi.fn();
    const second = vi.fn();
    const boom = vi.fn(() => {
      throw new Error('sdk down');
    });
    const getClient = () => clientWith(boom as never);
    listenForAstroHydrationErrors({ target, getClient, onError: first });
    const again = listenForAstroHydrationErrors({ target, getClient, onError: second }); // relaunch: the new options win
    again(); // the second registration's stop is a no-op: the first registration owns the listener
    target.dispatchEvent(hydrationError(new Error('x')));
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
    expect(() => flushQueuedAstroHydrationErrors({ target, getClient })).not.toThrow();
    expect(() => flushQueuedAstroHydrationErrors({ target: undefined })).not.toThrow();
    expect(() => flushQueuedAstroHydrationErrors({ target: new EventTarget() })).not.toThrow(); // never listened
  });

  it('a client lookup that throws is reported to onError and the error is queued, not lost', () => {
    const target = new EventTarget();
    const onError = vi.fn();
    const logException = vi.fn(() => Promise.resolve(undefined));
    let healthy = false;
    const options = {
      target,
      onError,
      getClient: () => {
        if (!healthy) {
          throw new Error('carrier unavailable');
        }
        return clientWith(logException);
      },
    };
    listenForAstroHydrationErrors(options);
    target.dispatchEvent(hydrationError(new Error('x')));
    expect(onError).toHaveBeenCalledTimes(1);
    expect(logException).not.toHaveBeenCalled();
    healthy = true;
    flushQueuedAstroHydrationErrors(options);
    expect(logException).toHaveBeenCalledTimes(1);
  });

  // The queue covers ONLY the launch window: after the flush that ends it, an error with no client (a stopped or killed SDK) is dropped,
  // not queued for ever and not reported by a later, unrelated flush.
  it('stops queueing once the launch window has been flushed', () => {
    const target = new EventTarget();
    const logException = vi.fn(() => Promise.resolve(undefined));
    let client: Bugsee | undefined;
    const options = { target, getClient: () => client };
    listenForAstroHydrationErrors(options);
    flushQueuedAstroHydrationErrors(options); // launch resolved (or failed): the window is over
    target.dispatchEvent(hydrationError(new Error('after the SDK went away'))); // no client
    client = clientWith(logException);
    flushQueuedAstroHydrationErrors(options);
    expect(logException).not.toHaveBeenCalled();
  });

  it('a relaunch opens a new queueing window', () => {
    const target = new EventTarget();
    const logException = vi.fn(() => Promise.resolve(undefined));
    let client: Bugsee | undefined;
    const options = { target, getClient: () => client };
    listenForAstroHydrationErrors(options);
    flushQueuedAstroHydrationErrors(options);
    listenForAstroHydrationErrors(options); // registerClient again (relaunch)
    target.dispatchEvent(hydrationError(new Error('during the relaunch')));
    client = clientWith(logException);
    flushQueuedAstroHydrationErrors(options);
    expect(logException).toHaveBeenCalledTimes(1);
  });

  it('a throwing onError never escapes the listener (and the error is still queued)', () => {
    const target = new EventTarget();
    const logException = vi.fn(() => Promise.resolve(undefined));
    let healthy = false;
    const options = {
      target,
      onError: () => {
        throw new Error('sink failed');
      },
      getClient: () => {
        if (!healthy) {
          throw new Error('carrier unavailable');
        }
        return clientWith(logException);
      },
    };
    listenForAstroHydrationErrors(options);
    expect(() => target.dispatchEvent(hydrationError(new Error('x')))).not.toThrow();
    healthy = true;
    flushQueuedAstroHydrationErrors(options);
    expect(logException).toHaveBeenCalledTimes(1);
  });

  // Two overlapping registrations: one fails (no client) while the other is still resolving. The window stays open until the LAST settles.
  it('keeps the launch window open while another registration is still pending', () => {
    const target = new EventTarget();
    const logException = vi.fn(() => Promise.resolve(undefined));
    let client: Bugsee | undefined;
    const options = { target, getClient: () => client };
    listenForAstroHydrationErrors(options); // registration A
    listenForAstroHydrationErrors(options); // registration B, overlapping
    target.dispatchEvent(hydrationError(new Error('during both')));
    flushQueuedAstroHydrationErrors(options); // A fails: no client, B still pending
    expect(logException).not.toHaveBeenCalled();
    target.dispatchEvent(hydrationError(new Error('while B resolves'))); // must still queue
    client = clientWith(logException);
    flushQueuedAstroHydrationErrors(options); // B succeeds
    expect(logException).toHaveBeenCalledTimes(2);
    target.dispatchEvent(hydrationError(new Error('after both'))); // window closed, client exists: reported directly
    expect(logException).toHaveBeenCalledTimes(3);
  });

  it('a client lookup that throws while flushing drops the queue only once the last registration has settled, and never throws', () => {
    const target = new EventTarget();
    const options = {
      target,
      getClient: () => {
        throw new Error('carrier unavailable');
      },
      onError: () => undefined,
    };
    listenForAstroHydrationErrors(options);
    target.dispatchEvent(hydrationError(new Error('x')));
    expect(() => flushQueuedAstroHydrationErrors(options)).not.toThrow();
    // the window is closed now: nothing is queued any more
    target.dispatchEvent(hydrationError(new Error('y')));
    expect(() => flushQueuedAstroHydrationErrors(options)).not.toThrow();
  });

  // `launch({ carrier })` keeps the client on a custom carrier object, not on globalThis: the listener must look there.
  it('finds the client on a custom carrier', () => {
    const target = new EventTarget();
    const carrier = {};
    const logException = vi.fn(() => Promise.resolve(undefined));
    setCarrierClient(clientWith(logException), carrier);
    listenForAstroHydrationErrors({ target, carrier });
    flushQueuedAstroHydrationErrors({ target, carrier });
    target.dispatchEvent(hydrationError(new Error('on a custom carrier')));
    expect(logException).toHaveBeenCalledTimes(1);
  });

  // core's relaunch KEEPS `carrier` and `onError` from the previous launch and lets an explicit one win; the listener mirrors that.
  it('a re-registration without options keeps the earlier carrier and onError; an explicit one wins', () => {
    const target = new EventTarget();
    const carrier = {};
    const logException = vi.fn(() => Promise.resolve(undefined));
    setCarrierClient(clientWith(logException), carrier);
    const kept = vi.fn();
    listenForAstroHydrationErrors({ target, carrier, onError: kept });
    listenForAstroHydrationErrors({ target }); // a plain relaunch(): nothing explicit
    target.dispatchEvent(hydrationError(new Error('still on the custom carrier')));
    expect(logException).toHaveBeenCalledTimes(1); // found on the kept carrier, not on globalThis
    const explicit = vi.fn();
    const boom = () => {
      throw new Error('sdk down');
    };
    setCarrierClient(clientWith(boom as never), carrier);
    listenForAstroHydrationErrors({ target, onError: explicit }); // explicit onError wins, carrier is still kept
    target.dispatchEvent(hydrationError(new Error('x')));
    expect(explicit).toHaveBeenCalledTimes(1);
    expect(kept).not.toHaveBeenCalled();
  });

  it('after the launch window a failing client lookup notifies onError ONCE (no second lookup through reportError)', () => {
    const target = new EventTarget();
    const onError = vi.fn();
    const getClient = vi.fn(() => {
      throw new Error('carrier unavailable');
    });
    const options = { target, getClient, onError };
    listenForAstroHydrationErrors(options);
    flushQueuedAstroHydrationErrors(options); // the window is closed
    getClient.mockClear();
    onError.mockClear();
    target.dispatchEvent(hydrationError(new Error('x')));
    expect(onError).toHaveBeenCalledTimes(1);
    expect(getClient).toHaveBeenCalledTimes(1);
  });

  it('that notice told to an onError that REJECTS leaves no rejection unhandled', async () => {
    const unhandled: unknown[] = [];
    const listen = (reason: unknown): void => void unhandled.push(reason);
    const proc = (globalThis as unknown as { process: UnhandledHost }).process;
    proc.on('unhandledRejection', listen);
    try {
      let told = 0;
      // a plain async function: a `vi.fn` would attach its own handlers to the promise it returns
      const onError = async (): Promise<void> => {
        told++;
        throw new Error('sink rejects');
      };
      const target = new EventTarget();
      const options = {
        target,
        getClient: () => {
          throw new Error('carrier unavailable');
        },
        onError,
      };
      listenForAstroHydrationErrors(options);
      flushQueuedAstroHydrationErrors(options); // the window is closed
      target.dispatchEvent(hydrationError(new Error('x')));
      await new Promise((r) => setTimeout(r, 20));
      expect(told).toBeGreaterThanOrEqual(1);
      expect(unhandled).toEqual([]);
    } finally {
      proc.off('unhandledRejection', listen);
    }
  });
});

describe('stopListeningForAstroHydrationErrors', () => {
  it('removes the listener of a target the page moved away from, and forgets its queue', () => {
    const target = new EventTarget();
    const logException = vi.fn(() => Promise.resolve(undefined));
    // no client yet: the error is QUEUED inside the launch window
    listenForAstroHydrationErrors({ target, getClient: () => undefined });
    target.dispatchEvent(hydrationError(new Error('queued')));
    stopListeningForAstroHydrationErrors(target);
    target.dispatchEvent(hydrationError(new Error('late')));
    // a later registration on the same target is a NEW listener with an empty queue: flushing it reports nothing of the old one
    const options = { target, getClient: () => clientWith(logException) };
    listenForAstroHydrationErrors(options);
    flushQueuedAstroHydrationErrors(options);
    expect(logException).not.toHaveBeenCalled();
    target.dispatchEvent(hydrationError(new Error('again')));
    expect(logException).toHaveBeenCalledTimes(1); // exactly one listener
  });

  it('is a no-op for a target nobody is listening on, and does not touch other targets', () => {
    const other = new EventTarget();
    const logException = vi.fn(() => Promise.resolve(undefined));
    listenForAstroHydrationErrors({ target: other, getClient: () => clientWith(logException) });
    expect(() => stopListeningForAstroHydrationErrors(new EventTarget())).not.toThrow();
    other.dispatchEvent(hydrationError(new Error('x')));
    expect(logException).toHaveBeenCalledTimes(1);
  });
});

describe('holding a launch window on a listener without merging options', () => {
  it('reports false when nothing listens on the target', () => {
    expect(holdAstroHydrationWindow(new EventTarget())).toBe(false);
  });

  it('opens the queueing window while the listener keeps its own options, and merges them later without opening another', () => {
    const target = new EventTarget();
    const first = vi.fn(() => Promise.resolve(undefined));
    const second = vi.fn(() => Promise.resolve(undefined));
    let current: Bugsee | undefined; // the first host's client: stopped for a relaunch
    listenForAstroHydrationErrors({ target, getClient: () => current });
    flushQueuedAstroHydrationErrors({ target }); // the first registration settled: the window is closed
    const early = new Error('dropped');
    target.dispatchEvent(hydrationError(early)); // no window, no client: dropped
    expect(holdAstroHydrationWindow(target)).toBe(true); // a relaunch of that host begins
    const during = new Error('during the restart');
    target.dispatchEvent(hydrationError(during)); // queued, and the listener still looks where it did
    current = clientWith(first);
    const afterRestart = { target, getClient: () => clientWith(second) };
    updateAstroHydrationOptions(afterRestart); // success: the new routing
    flushQueuedAstroHydrationErrors(afterRestart);
    expect(second).toHaveBeenCalledTimes(1);
    expect((second.mock.calls[0] as unknown[])[0]).toBe(during);
    expect(first).not.toHaveBeenCalled();
    target.dispatchEvent(hydrationError(new Error('later')));
    expect(second).toHaveBeenCalledTimes(2); // routed to the merged options
    // the hold was settled by that one flush: the window is closed again, so a later error with no client is dropped
    expect(holdAstroHydrationWindow(new EventTarget())).toBe(false);
  });

  it('a held window that is settled WITHOUT merging leaves the routing untouched', () => {
    const target = new EventTarget();
    const owner = vi.fn(() => Promise.resolve(undefined));
    const options = { target, getClient: () => clientWith(owner) };
    listenForAstroHydrationErrors(options);
    flushQueuedAstroHydrationErrors(options);
    expect(holdAstroHydrationWindow(target)).toBe(true);
    flushQueuedAstroHydrationErrors({ target, getClient: () => undefined }); // a failed sibling launch: settle only
    const error = new Error('island');
    target.dispatchEvent(hydrationError(error));
    expect(owner).toHaveBeenCalledTimes(1);
    expect((owner.mock.calls[0] as unknown[])[0]).toBe(error);
  });

  it('updating options for a target nobody listens on is a no-op', () => {
    expect(() =>
      updateAstroHydrationOptions({ target: new EventTarget(), getClient: () => undefined }),
    ).not.toThrow();
  });
});
