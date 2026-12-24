import type { Bugsee } from '@bugsee/browser';
import { setCarrierPendingLaunch } from '@bugsee/core';
import { ObjectAssign } from '@bugsee/util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  observeZoneUnhandledRejections,
  WINDOW_GRACE_MS,
  type ZoneRejectionOptions,
} from './zone-rejections';

/** The node test environment has no window: say it is a browser unless a test is about the server. */
const observe = (options: ZoneRejectionOptions = {}) =>
  observeZoneUnhandledRejections({ server: false, ...options });

// zone.js (0.16, 0.15 …) ends an unhandled ZoneAwarePromise rejection that NO zone handled by calling
// `Zone.__zone_symbol__unhandledPromiseRejectionHandler(e)`. By default `e` is the RAW rejection (zone.js
// does not wrap it), and zone's own handler builds a `PromiseRejectionEvent` from `e.promise` — undefined
// for a raw value, so the constructor throws, zone swallows it, and NO window listener ever fires. These
// tests drive that handler slot with fakes of both shapes.

const HANDLER = '__zone_symbol__unhandledPromiseRejectionHandler';

type Slot = ((this: unknown, e: unknown) => void) | undefined;
type FakeZone = Record<string, unknown>;
const slotOf = (zone: FakeZone): NonNullable<Slot> => zone[HANDLER] as NonNullable<Slot>;

function fakeClient() {
  const logException = vi.fn(
    (
      _error: unknown,
      _options?: { mechanism?: string; unhandled?: boolean },
    ): Promise<{ ok: true }> => Promise.resolve({ ok: true }),
  );
  return { client: { logException } as unknown as Bugsee, logException };
}

/** What zone.js passes in its WRAPPING mode (`__zone_symbol__DISABLE_WRAPPING_UNCAUGHT_PROMISE_REJECTION = false`). */
const wrapped = (rejection: unknown) => ({
  rejection,
  promise: Promise.resolve(),
  zone: {},
  task: {},
});

const restore: Array<() => void> = [];
afterEach(() => {
  for (const undo of restore.splice(0)) undo();
  delete (globalThis as { Zone?: unknown }).Zone;
});

describe('observeZoneUnhandledRejections', () => {
  it('reports a RAW rejection zone.js hands over (the shape that never reaches a window listener)', () => {
    const { client, logException } = fakeClient();
    const zone: FakeZone = {};
    restore.push(observe({ getClient: () => client, zone }));
    const error = new Error('outside the zone');
    slotOf(zone).call(undefined, error);
    expect(logException).toHaveBeenCalledTimes(1);
    expect(logException.mock.calls[0]?.[0]).toBe(error);
    expect(logException.mock.calls[0]?.[1]?.mechanism).toBe('unhandledrejection');
  });

  it('a zone rejection is not a crash: it carries no `unhandled` flag (the client files it unhandled, as an error)', () => {
    const { client, logException } = fakeClient();
    const zone: FakeZone = {};
    restore.push(observe({ getClient: () => client, zone }));
    slotOf(zone).call(undefined, new Error('outside the zone'));
    expect('unhandled' in (logException.mock.calls[0]?.[1] ?? {})).toBe(false);
  });

  it('reports a raw PRIMITIVE rejection too', () => {
    const { client, logException } = fakeClient();
    const zone: FakeZone = {};
    restore.push(observe({ getClient: () => client, zone }));
    slotOf(zone).call(undefined, 'a string reason');
    expect(logException.mock.calls[0]?.[0]).toBe('a string reason');
  });

  describe('the wrapper shape (zone.js wrapping mode)', () => {
    it('reports the wrapper`s `rejection` (zone.js`s own dispatch throws in every engine, so nothing else would), then chains with the wrapper untouched', () => {
      const { client, logException } = fakeClient();
      const prior = vi.fn();
      const zone: FakeZone = { [HANDLER]: prior };
      restore.push(observe({ getClient: () => client, zone }));
      const error = new Error('wrapped');
      const input = wrapped(error);
      slotOf(zone).call(undefined, input);
      expect(logException).toHaveBeenCalledTimes(1);
      expect(logException.mock.calls[0]?.[0]).toBe(error);
      expect(prior.mock.calls[0]?.[0]).toBe(input);
    });

    it('a wrapped PRIMITIVE is reported as the primitive (shape: no frames, label)', () => {
      const { client, logException } = fakeClient();
      const zone: FakeZone = {};
      restore.push(observe({ getClient: () => client, zone }));
      slotOf(zone).call(undefined, wrapped('wrapped string'));
      expect(logException.mock.calls[0]?.[0]).toBe('wrapped string');
      expect((logException.mock.calls[0]?.[1] as { callSiteStack?: string }).callSiteStack).toBe(
        '',
      );
    });

    it('zone.js`s own handler throwing does not lose the report (reported BEFORE it runs) and is not swallowed', () => {
      const { client, logException } = fakeClient();
      const prior = vi.fn(() => {
        throw new TypeError('task.zone is undefined');
      });
      const zone: FakeZone = { [HANDLER]: prior };
      restore.push(observe({ getClient: () => client, zone }));
      expect(() => slotOf(zone).call(undefined, wrapped('x'))).toThrow('task.zone is undefined');
      expect(logException).toHaveBeenCalledTimes(1);
    });
  });

  // #690: in the wrapping mode Chromium and WebKit deliver a window `unhandledrejection` one task AFTER zone.js's own dispatch threw; core files
  // it, and cannot dedupe a reason that is not the same Error object. So a wrapped non-Error reason waits for that event.
  describe('a wrapped non-Error reason is not reported twice (the window may hear of it too)', () => {
    type Listener = (event: { reason?: unknown }) => void;
    const listeners = new Map<string, Set<Listener>>();
    const fireWindow = (type: string, event: { reason?: unknown } = {}) => {
      for (const l of [...(listeners.get(type) ?? [])]) l(event);
    };
    const count = (type: string) => listeners.get(type)?.size ?? 0;
    const adds: string[] = [];
    let pageHideCapture = false;
    const docListeners = new Set<() => void>();
    const docCapture: unknown[] = [];
    const doc = {
      visibilityState: 'visible',
      addEventListener: (type: string, l: () => void, capture?: boolean) => {
        if (type !== 'visibilitychange') return;
        docCapture.push(capture);
        docListeners.add(l);
      },
      removeEventListener: (type: string, l: () => void, capture?: boolean) => {
        if (type === 'visibilitychange' && capture === true) docListeners.delete(l);
      },
    };
    const fireVisibility = (state: string) => {
      doc.visibilityState = state;
      for (const l of [...docListeners]) l();
    };
    const installWindow = () => {
      const g = globalThis as Record<string, unknown>;
      adds.length = 0;
      g.addEventListener = (type: string, l: Listener, capture?: boolean) => {
        adds.push(type);
        if (type === 'pagehide') pageHideCapture = capture === true;
        listeners.set(type, (listeners.get(type) ?? new Set()).add(l));
      };
      g.removeEventListener = (type: string, l: Listener, capture?: boolean) => {
        if (type === 'pagehide' && capture !== true) return; // a capture listener is removed with capture: true only
        listeners.get(type)?.delete(l);
      };
      doc.visibilityState = 'visible';
      docListeners.clear();
      docCapture.length = 0;
      g.document = doc;
      vi.useFakeTimers();
      restore.push(() => {
        vi.useRealTimers();
        listeners.clear();
        delete g.addEventListener;
        delete g.removeEventListener;
        delete g.document;
      });
    };
    const setup = (launchOptions: Record<string, unknown> = {}) => {
      installWindow();
      const { client, logException } = fakeClient();
      (client as unknown as { getLaunchOptions: () => Record<string, unknown> }).getLaunchOptions =
        () => launchOptions;
      const zone: FakeZone = {};
      restore.push(observe({ getClient: () => client, zone }));
      return { zone, logException };
    };

    it('the window event for the SAME reason cancels the report (core files that one): exactly one report in all', () => {
      const { zone, logException } = setup();
      slotOf(zone).call(undefined, wrapped('twice'));
      expect(logException).not.toHaveBeenCalled(); // held back
      fireWindow('unhandledrejection', { reason: 'twice' });
      vi.advanceTimersByTime(WINDOW_GRACE_MS * 10);
      expect(logException).not.toHaveBeenCalled(); // the window path reports it; ours never does
      expect(count('unhandledrejection') + count('pagehide')).toBe(0); // listeners released
    });

    it('with no window event (Firefox) it is sent once the grace period ends, never lost', () => {
      const { zone, logException } = setup();
      slotOf(zone).call(undefined, wrapped('only once'));
      vi.advanceTimersByTime(WINDOW_GRACE_MS - 1);
      expect(logException).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(logException).toHaveBeenCalledTimes(1);
      expect(logException.mock.calls[0]?.[0]).toBe('only once');
      expect(count('unhandledrejection') + count('pagehide')).toBe(0);
      fireWindow('unhandledrejection', { reason: 'only once' }); // a late event does nothing more
      expect(logException).toHaveBeenCalledTimes(1);
    });

    it('a window event for ANOTHER reason does not cancel it', () => {
      const { zone, logException } = setup();
      slotOf(zone).call(undefined, wrapped('mine'));
      fireWindow('unhandledrejection', { reason: 'someone else' });
      fireWindow('unhandledrejection', {});
      expect(count('unhandledrejection')).toBe(1); // still waiting
      vi.advanceTimersByTime(WINDOW_GRACE_MS);
      expect(logException).toHaveBeenCalledTimes(1);
    });

    it('a page going away sends it at once (the pending report is not lost with the page), and only once', () => {
      const { zone, logException } = setup();
      slotOf(zone).call(undefined, wrapped('leaving'));
      fireWindow('pagehide');
      expect(logException).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(WINDOW_GRACE_MS * 10);
      expect(logException).toHaveBeenCalledTimes(1);
    });

    it('a DOM Event and a plain object reason are held back too (core cannot dedupe a described Event by identity)', () => {
      const { zone, logException } = setup();
      const event = new Event('x');
      const object = { code: 1 };
      slotOf(zone).call(undefined, wrapped(event));
      slotOf(zone).call(undefined, wrapped(object));
      expect(logException).not.toHaveBeenCalled();
      fireWindow('unhandledrejection', { reason: event });
      fireWindow('unhandledrejection', { reason: object });
      vi.advanceTimersByTime(WINDOW_GRACE_MS * 10);
      expect(logException).not.toHaveBeenCalled();
    });

    it('NaN is the same reason on both paths', () => {
      const { zone, logException } = setup();
      slotOf(zone).call(undefined, wrapped(Number.NaN));
      fireWindow('unhandledrejection', { reason: Number.NaN });
      vi.advanceTimersByTime(WINDOW_GRACE_MS * 10);
      expect(logException).not.toHaveBeenCalled();
    });

    it('one window event answers ONE held rejection: two equal reasons are filed once by the window, once by us', () => {
      const { zone, logException } = setup();
      slotOf(zone).call(undefined, wrapped('same'));
      slotOf(zone).call(undefined, wrapped('same'));
      fireWindow('unhandledrejection', { reason: 'same' });
      vi.advanceTimersByTime(WINDOW_GRACE_MS);
      expect(logException).toHaveBeenCalledTimes(1);
    });

    it('a burst shares ONE pair of listeners, and releases them when the last one is settled', () => {
      const { zone, logException } = setup();
      for (let i = 0; i < 50; i++) slotOf(zone).call(undefined, wrapped(`burst ${i}`));
      expect(count('unhandledrejection')).toBe(1);
      expect(count('pagehide')).toBe(1);
      expect(adds).toEqual(['unhandledrejection', 'pagehide']); // added once, not once per rejection
      fireWindow('unhandledrejection', { reason: 'burst 3' });
      expect(count('unhandledrejection')).toBe(1); // 49 still waiting
      vi.advanceTimersByTime(WINDOW_GRACE_MS);
      expect(logException).toHaveBeenCalledTimes(49);
      expect(count('unhandledrejection') + count('pagehide')).toBe(0);
    });

    it('a hostile reason cannot make the delayed report throw out of the timer', () => {
      const onError = vi.fn();
      installWindow();
      const zone: FakeZone = {};
      const { client } = fakeClient();
      (client as unknown as { getLaunchOptions: () => object }).getLaunchOptions = () => ({});
      restore.push(observe({ zone, onError, getClient: () => client }));
      // an object that is fine while the observer decides to hold it back, and hostile by the time the report reads it
      let armed = false;
      const hostile = new Proxy(
        {},
        {
          getPrototypeOf: () => {
            if (armed) throw new Error('hostile reason');
            return Object.prototype;
          },
          get: (_t, key) => {
            if (armed) throw new Error('hostile reason');
            return key === 'then' ? undefined : undefined;
          },
          has: () => {
            if (armed) throw new Error('hostile reason');
            return false;
          },
          ownKeys: () => {
            if (armed) throw new Error('hostile reason');
            return [];
          },
        },
      );
      slotOf(zone).call(undefined, wrapped(hostile));
      expect(adds).toEqual(['unhandledrejection', 'pagehide']); // it IS held: the timer path below is the one under test
      armed = true;
      expect(() => vi.advanceTimersByTime(WINDOW_GRACE_MS)).not.toThrow();
    });

    it('every held rejection is sent when the page unloads, and the unload listener is a CAPTURE one (it runs before the SDK flushes)', () => {
      const { zone, logException } = setup();
      for (const r of ['a', 'b', 'c']) slotOf(zone).call(undefined, wrapped(r));
      expect(pageHideCapture).toBe(true);
      fireWindow('pagehide');
      expect(logException.mock.calls.map((c) => c[0])).toEqual(['a', 'b', 'c']);
      expect(count('unhandledrejection') + count('pagehide')).toBe(0);
    });

    it('every held rejection is sent when the page is HIDDEN (the SDK flushes then, once), not when it is shown again', () => {
      const { zone, logException } = setup();
      for (const r of ['x', 'y']) slotOf(zone).call(undefined, wrapped(r));
      expect(docCapture).toEqual([true]); // one capture listener, so it runs before the SDK's own
      fireVisibility('visible');
      expect(logException).not.toHaveBeenCalled();
      fireVisibility('hidden');
      expect(logException.mock.calls.map((c) => c[0])).toEqual(['x', 'y']);
      expect(docListeners.size).toBe(0); // released with the last one
    });

    it('a rejection that arrives while the page is already hidden is sent at once, without listening', () => {
      const { zone, logException } = setup();
      doc.visibilityState = 'hidden';
      slotOf(zone).call(undefined, wrapped('already hidden'));
      expect(logException).toHaveBeenCalledTimes(1);
      expect(adds).toEqual([]);
    });

    it('without a document (a window only) the hold still works and nothing throws', () => {
      const { zone, logException } = setup();
      delete (globalThis as Record<string, unknown>).document;
      slotOf(zone).call(undefined, wrapped('no document'));
      vi.advanceTimersByTime(WINDOW_GRACE_MS);
      expect(logException).toHaveBeenCalledTimes(1);
    });

    it('+0 and -0 are one reason', () => {
      const { zone, logException } = setup();
      slotOf(zone).call(undefined, wrapped(0));
      fireWindow('unhandledrejection', { reason: -0 });
      vi.advanceTimersByTime(WINDOW_GRACE_MS * 10);
      expect(logException).not.toHaveBeenCalled();
    });

    it('with detectCrashes OFF nothing files the window event, so the observer reports at once and never listens (no regression: one report)', () => {
      const { zone, logException } = setup({ 'com.bugsee.option.detect.crash': false });
      slotOf(zone).call(undefined, wrapped('no window path'));
      expect(logException).toHaveBeenCalledTimes(1);
      expect(adds).toEqual([]);
      fireWindow('unhandledrejection', { reason: 'no window path' });
      expect(logException).toHaveBeenCalledTimes(1);
    });

    it('with no client yet the observer does not hold anything back (there is nothing to file the window event)', () => {
      installWindow();
      const zone: FakeZone = {};
      restore.push(observe({ getClient: () => undefined, zone }));
      slotOf(zone).call(undefined, wrapped('no client'));
      expect(adds).toEqual([]);
    });

    it('while a launch is in flight (default resolver) it is held: the early buffer replays the window event', () => {
      installWindow();
      const zone: FakeZone = {};
      const carrier = globalThis as unknown as object;
      setCarrierPendingLaunch(new Promise<void>(() => {}), carrier);
      restore.push(() => setCarrierPendingLaunch(undefined, carrier));
      restore.push(observe({ zone }));
      slotOf(zone).call(undefined, wrapped('during launch'));
      expect(adds).toEqual(['unhandledrejection', 'pagehide']);
    });

    it('a wrapped Error is reported at once (core dedupes it by identity), without listening', () => {
      const { zone, logException } = setup();
      slotOf(zone).call(undefined, wrapped(new Error('same object')));
      expect(logException).toHaveBeenCalledTimes(1);
      expect(count('unhandledrejection')).toBe(0);
    });

    it('a RAW (unwrapped) rejection is reported at once: the window never hears of it', () => {
      const { zone, logException } = setup();
      slotOf(zone).call(undefined, 'raw string');
      expect(logException).toHaveBeenCalledTimes(1);
      expect(count('unhandledrejection')).toBe(0);
    });

    it('a window without removeEventListener cannot hold anything back: sent at once', () => {
      const { zone, logException } = setup();
      delete (globalThis as Record<string, unknown>).removeEventListener;
      slotOf(zone).call(undefined, wrapped('no remove'));
      expect(logException).toHaveBeenCalledTimes(1);
    });
  });

  it('does not mistake a raw object that merely has a `rejection` field for the wrapper', () => {
    const { client, logException } = fakeClient();
    const zone: FakeZone = {};
    restore.push(observe({ getClient: () => client, zone }));
    const raw = { rejection: 'mine' };
    slotOf(zone).call(undefined, raw);
    expect(logException.mock.calls[0]?.[0]).toBe(raw);
  });

  it('only the COMPLETE wrapper shape is a wrapper (each of rejection, promise, zone, task is required)', () => {
    const full = wrapped('r') as Record<string, unknown>;
    for (const missing of ['promise', 'zone', 'task']) {
      const { client, logException } = fakeClient();
      const zone: FakeZone = {};
      restore.push(observe({ getClient: () => client, zone }));
      const partial = { ...full };
      delete partial[missing];
      slotOf(zone).call(undefined, partial);
      expect(logException, `without ${missing}`).toHaveBeenCalledTimes(1);
      expect(logException.mock.calls[0]?.[0]).toBe(partial);
    }
  });

  it('a hostile rejection (a Proxy whose `has` trap throws) never escapes into zone.js and still chains', () => {
    const prior = vi.fn();
    const zone: FakeZone = { [HANDLER]: prior };
    const onError = vi.fn();
    restore.push(observe({ getClient: () => fakeClient().client, onError, zone }));
    const hostile = new Proxy(
      {},
      {
        has() {
          throw new Error('trap');
        },
      },
    );
    expect(() => slotOf(zone).call(undefined, hostile)).not.toThrow();
    expect(prior).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('reports a null / undefined raw rejection (legal JS) without throwing', () => {
    const { client, logException } = fakeClient();
    const zone: FakeZone = {};
    restore.push(observe({ getClient: () => client, zone }));
    for (const value of [null, undefined]) {
      expect(() => slotOf(zone).call(undefined, value)).not.toThrow();
    }
    expect(logException).toHaveBeenCalledTimes(2);
  });

  it('chains to the handler zone.js installed (its window-event dispatch survives), with the same `this` and argument, after reporting', () => {
    const order: string[] = [];
    const prior = vi.fn(function (this: unknown, _e: unknown) {
      order.push('prior');
    });
    const zone: FakeZone = { [HANDLER]: prior };
    const logException = vi.fn(() => {
      order.push('report');
      return Promise.resolve({ ok: true });
    });
    restore.push(
      observe({
        getClient: () => ({ logException }) as unknown as Bugsee,
        zone,
      }),
    );
    const error = new Error('x');
    const self = {};
    slotOf(zone).call(self, error);
    expect(order).toEqual(['report', 'prior']);
    expect(prior.mock.calls[0]).toEqual([error]);
    expect(prior.mock.contexts[0]).toBe(self);
  });

  it('still chains when the report throws (an SDK failure never costs zone.js its own handler) and tells onError', () => {
    const prior = vi.fn();
    const zone: FakeZone = { [HANDLER]: prior };
    const onError = vi.fn();
    restore.push(
      observe({
        getClient: () => {
          throw new Error('resolver broke');
        },
        onError,
        zone,
      }),
    );
    expect(() => slotOf(zone).call(undefined, new Error('x'))).not.toThrow();
    expect(prior).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalled();
  });

  describe('one hook per Zone, owned per caller', () => {
    it('(b) a second install (a second app, an HMR re-bootstrap) keeps ONE hook: one report per rejection, the latest options win', () => {
      const first = fakeClient();
      const second = fakeClient();
      const zone: FakeZone = {};
      restore.push(observe({ getClient: () => first.client, zone }));
      const hook = zone[HANDLER];
      restore.push(observe({ getClient: () => second.client, zone }));
      expect(zone[HANDLER]).toBe(hook);
      slotOf(zone).call(undefined, 'a primitive');
      expect(first.logException).not.toHaveBeenCalled();
      expect(second.logException).toHaveBeenCalledTimes(1);
    });

    it('(b) a second install AFTER another library chained over ours still does not stack a second hook', () => {
      const { client, logException } = fakeClient();
      const zone: FakeZone = {};
      restore.push(observe({ getClient: () => client, zone }));
      const ours = slotOf(zone);
      const library = vi.fn(function (this: unknown, e: unknown) {
        return ours.call(this, e); // the library chains after us
      });
      zone[HANDLER] = library;
      restore.push(observe({ getClient: () => client, zone }));
      expect(zone[HANDLER]).toBe(library); // nothing was stacked on top
      slotOf(zone).call(undefined, 'once');
      expect(logException).toHaveBeenCalledTimes(1);
    });

    it('(c) one caller`s uninstall does not remove the observer for the others (ref-counted)', () => {
      const { client, logException } = fakeClient();
      const zone: FakeZone = {};
      const offA = observe({ getClient: () => client, zone });
      const offB = observe({ getClient: () => client, zone });
      const hook = zone[HANDLER];
      offA();
      expect(zone[HANDLER]).toBe(hook);
      slotOf(zone).call(undefined, new Error('still observed'));
      expect(logException).toHaveBeenCalledTimes(1);
      offA(); // a repeated uninstall releases nothing more
      expect(zone[HANDLER]).toBe(hook);
      offB();
      expect(HANDLER in zone).toBe(false); // the last owner leaves: the slot is removed, not left as undefined
    });

    it('(c) after a caller released, the options of the owners that remain are used', () => {
      const first = fakeClient();
      const second = fakeClient();
      const zone: FakeZone = {};
      const offFirst = observe({ getClient: () => first.client, zone });
      restore.push(observe({ getClient: () => second.client, zone }));
      offFirst();
      slotOf(zone).call(undefined, 'x');
      expect(first.logException).not.toHaveBeenCalled();
      expect(second.logException).toHaveBeenCalledTimes(1);
    });

    it('(a) the uninstall works when another library chained after us: ours becomes a pass-through (no report, the chain intact)', () => {
      const { client, logException } = fakeClient();
      const prior = vi.fn();
      const zone: FakeZone = { [HANDLER]: prior };
      const off = observe({ getClient: () => client, zone });
      const ours = slotOf(zone);
      const library = vi.fn(function (this: unknown, e: unknown) {
        return ours.call(this, e);
      });
      zone[HANDLER] = library;
      off();
      expect(zone[HANDLER]).toBe(library); // not ours to remove: left in place
      slotOf(zone).call(undefined, new Error('after uninstall'));
      expect(logException).not.toHaveBeenCalled(); // no longer reporting
      expect(prior).toHaveBeenCalledTimes(1); // zone.js's own handler still runs through the chain
    });

    it('(a) an install after such an uninstall switches the same hook back on (nothing stacked)', () => {
      const { client, logException } = fakeClient();
      const zone: FakeZone = {};
      const off = observe({ getClient: () => client, zone });
      const ours = slotOf(zone);
      const library = (e: unknown) => ours(e);
      zone[HANDLER] = library;
      off();
      restore.push(observe({ getClient: () => client, zone }));
      expect(zone[HANDLER]).toBe(library);
      slotOf(zone).call(undefined, 'back on');
      expect(logException).toHaveBeenCalledTimes(1);
    });

    it('(b) another COPY of this module (a second bundle, an HMR reload) finds the same state and does not stack a hook', async () => {
      const { client, logException } = fakeClient();
      const zone: FakeZone = {};
      restore.push(observe({ getClient: () => client, zone }));
      const hook = zone[HANDLER];
      vi.resetModules();
      const copy = await import('./zone-rejections');
      restore.push(
        copy.observeZoneUnhandledRejections({ getClient: () => client, zone, server: false }),
      );
      expect(zone[HANDLER]).toBe(hook);
      slotOf(zone).call(undefined, 'once');
      expect(logException).toHaveBeenCalledTimes(1);
    });

    it('installs afresh when the slot was deleted behind our back', () => {
      const { client, logException } = fakeClient();
      const zone: FakeZone = {};
      restore.push(observe({ getClient: () => client, zone }));
      delete zone[HANDLER];
      restore.push(observe({ getClient: () => client, zone }));
      expect(typeof zone[HANDLER]).toBe('function');
      slotOf(zone).call(undefined, 'again');
      expect(logException).toHaveBeenCalledTimes(1);
    });

    it('the uninstall restores the prior handler, and leaves a slot someone else replaced alone', () => {
      const prior = vi.fn();
      const zone: FakeZone = { [HANDLER]: prior };
      const off = observe({ getClient: () => undefined, zone });
      expect(zone[HANDLER]).not.toBe(prior);
      off();
      expect(zone[HANDLER]).toBe(prior);

      const { client, logException } = fakeClient();
      const off2 = observe({ getClient: () => client, zone });
      expect(zone[HANDLER]).not.toBe(prior); // a fresh hook after a full release (no stale state kept)
      slotOf(zone).call(undefined, 'reinstalled');
      expect(logException).toHaveBeenCalledTimes(1);
      const theirs = vi.fn();
      zone[HANDLER] = theirs;
      off2();
      expect(zone[HANDLER]).toBe(theirs);
    });
  });

  describe('on a server (SSR)', () => {
    it('installs nothing when told it is a server, and the uninstall is callable', () => {
      const zone: FakeZone = {};
      const off = observeZoneUnhandledRejections({
        zone,
        server: true,
        getClient: () => undefined,
      });
      expect(HANDLER in zone).toBe(false);
      expect(() => off()).not.toThrow();
    });

    it('by default detects the server: no window/document, or Angular`s ngServerMode', () => {
      const g = globalThis as Record<string, unknown>;
      const zone: FakeZone = {};
      // node test environment: no window
      observeZoneUnhandledRejections({ zone });
      expect(HANDLER in zone).toBe(false);

      g.window = {};
      g.document = {};
      restore.push(() => {
        delete g.window;
        delete g.document;
        delete g.ngServerMode;
      });
      g.ngServerMode = true;
      observeZoneUnhandledRejections({ zone });
      expect(HANDLER in zone).toBe(false);

      g.ngServerMode = false;
      delete g.window; // a document but no window
      observeZoneUnhandledRejections({ zone });
      expect(HANDLER in zone).toBe(false);

      g.window = {};
      delete g.document;
      observeZoneUnhandledRejections({ zone });
      expect(HANDLER in zone).toBe(false); // window but no document

      g.document = {};
      restore.push(observeZoneUnhandledRejections({ zone }));
      expect(typeof zone[HANDLER]).toBe('function'); // a browser
    });
  });

  describe('DOM Events as the reason (the description every other rejection path gives)', () => {
    const tagged = (tag: string, fields: Record<string, unknown>) =>
      ObjectAssign({ [Symbol.toStringTag]: tag }, fields);

    it('a plain Event is reported as the described value ("error on <img>"), labelled `event`, with no frames', () => {
      const { client, logException } = fakeClient();
      const zone: FakeZone = {};
      restore.push(observe({ getClient: () => client, zone }));
      slotOf(zone).call(undefined, tagged('Event', { type: 'error', target: { tagName: 'IMG' } }));
      const [value, options] = logException.mock.calls[0] as [unknown, Record<string, unknown>];
      expect(value).toEqual({ name: 'Event', message: 'error on <img>' });
      expect(options.labels).toEqual(['rejection.reason:event']);
      expect(options.callSiteStack).toBe('');
      expect(options.extraDescription).toContain('a value of type object'); // the DESCRIBED value, as every other path says it
    });

    it('an ErrorEvent that carries a thrown error reports THAT error (it keeps its own stack): no label, no override', () => {
      const { client, logException } = fakeClient();
      const zone: FakeZone = {};
      restore.push(observe({ getClient: () => client, zone }));
      const thrown = new Error('inside the event');
      slotOf(zone).call(undefined, tagged('ErrorEvent', { error: thrown, message: 'm' }));
      const [value, options] = logException.mock.calls[0] as [unknown, Record<string, unknown>];
      expect(value).toBe(thrown);
      expect(options.labels).toBeUndefined();
      expect(options.callSiteStack).toBe(''); // never zone.js's drain frames
    });

    it('a CustomEvent wrapping the real reason is unwrapped, and classified by what it carried', () => {
      const { client, logException } = fakeClient();
      const zone: FakeZone = {};
      restore.push(observe({ getClient: () => client, zone }));
      slotOf(zone).call(undefined, tagged('CustomEvent', { detail: { reason: 'inner string' } }));
      const [value, options] = logException.mock.calls[0] as [unknown, Record<string, unknown>];
      expect(value).toBe('inner string');
      expect(options.labels).toEqual(['rejection.reason:string']);
    });
  });

  describe('a configured zone.js symbol prefix (`__Zone_symbol_prefix`)', () => {
    it('uses the slot zone.js reads, named by its own `__symbol__`', () => {
      const { client, logException } = fakeClient();
      const slot = '__app_symbol__unhandledPromiseRejectionHandler';
      const zone: FakeZone = {
        __symbol__(name: string) {
          return `__app_symbol__${name}`;
        },
      };
      restore.push(observe({ getClient: () => client, zone }));
      expect(HANDLER in zone).toBe(false); // not the default slot
      (zone[slot] as (e: unknown) => void)('prefixed');
      expect(logException).toHaveBeenCalledTimes(1);
    });

    it('a second install on a prefixed zone reuses the hook (the liveness check reads the prefixed slot too)', () => {
      const { client, logException } = fakeClient();
      const slot = '__app_symbol__unhandledPromiseRejectionHandler';
      const zone: FakeZone = { __symbol__: (name: string) => `__app_symbol__${name}` };
      restore.push(observe({ getClient: () => client, zone }));
      const hook = zone[slot];
      restore.push(observe({ getClient: () => client, zone }));
      expect(zone[slot]).toBe(hook);
      (zone[slot] as (e: unknown) => void)('once');
      expect(logException).toHaveBeenCalledTimes(1);
    });

    it('falls back to the default slot when `__symbol__` is absent, not a function, or answers nothing usable', () => {
      for (const symbol of [undefined, 'nope', () => 42, () => '']) {
        const zone: FakeZone = { __symbol__: symbol };
        const off = observe({ getClient: () => undefined, zone });
        expect(typeof zone[HANDLER]).toBe('function');
        off();
        expect(HANDLER in zone).toBe(false);
      }
    });
  });

  describe('the report shape', () => {
    it('a non-Error rejection is reported with NO frames (never zone.js`s own), the structural label and the "cannot be named" line', () => {
      const { client, logException } = fakeClient();
      const zone: FakeZone = {};
      restore.push(observe({ getClient: () => client, zone }));
      slotOf(zone).call(undefined, 'a string reason');
      const options = logException.mock.calls[0]?.[1] as Record<string, unknown>;
      expect(options.callSiteStack).toBe('');
      expect(options.labels).toEqual(['rejection.reason:string']);
      expect(options.extraDescription).toContain('a value of type string');
      expect(options.mechanism).toBe('unhandledrejection');
    });

    it('a bare object and a null are labelled by their kind', () => {
      const { client, logException } = fakeClient();
      const zone: FakeZone = {};
      restore.push(observe({ getClient: () => client, zone }));
      slotOf(zone).call(undefined, { code: 1 });
      slotOf(zone).call(undefined, null);
      const labels = logException.mock.calls.map(
        (c) => (c[1] as { labels?: string[] }).labels?.[0],
      );
      expect(labels).toEqual(['rejection.reason:object', 'rejection.reason:null']);
    });

    it('a STACKLESS Error is not given zone.js`s drain frames as its call site either (marker-only, like a primitive)', () => {
      const { client, logException } = fakeClient();
      const zone: FakeZone = {};
      restore.push(observe({ getClient: () => client, zone }));
      const stackless = new Error('stripped');
      stackless.stack = '';
      slotOf(zone).call(undefined, stackless);
      const [value, options] = logException.mock.calls[0] as [unknown, Record<string, unknown>];
      expect(value).toBe(stackless);
      expect(options.callSiteStack).toBe('');
      expect(options.labels).toBeUndefined(); // it IS an Error: no structural label
    });

    it('an Error keeps its own stack: no label, no description override', () => {
      const { client, logException } = fakeClient();
      const zone: FakeZone = {};
      restore.push(observe({ getClient: () => client, zone }));
      slotOf(zone).call(undefined, new Error('has a stack'));
      const options = logException.mock.calls[0]?.[1] as Record<string, unknown>;
      expect(options.labels).toBeUndefined();
      expect(options.extraDescription).toBeUndefined();
      expect(options.callSiteStack).toBe(''); // it uses its OWN frames; the empty call site only forbids zone.js's
    });
  });

  it('is a no-op returning a callable uninstall when there is no zone.js (zoneless Angular)', () => {
    const off = observe({ getClient: () => undefined });
    expect(typeof off).toBe('function');
    expect(() => off()).not.toThrow();
    expect(typeof observeZoneUnhandledRejections({ zone: null as never })).toBe('function');
  });

  it('finds the global Zone by default', () => {
    const { client, logException } = fakeClient();
    const zone: FakeZone = {};
    (globalThis as { Zone?: unknown }).Zone = zone;
    restore.push(observe({ getClient: () => client }));
    slotOf(zone).call(undefined, new Error('global zone'));
    expect(logException).toHaveBeenCalledTimes(1);
  });

  it('never throws on a hostile options argument', () => {
    expect(() => observeZoneUnhandledRejections(null as never)).not.toThrow();
  });
});
